#include <assert.h>
#include <bare/module.h>
#include <fpdf_annot.h>
#include <fpdf_doc.h>
#include <fpdf_edit.h>
#include <fpdf_flatten.h>
#include <fpdf_formfill.h>
#include <fpdf_ppo.h>
#include <fpdf_progressive.h>
#include <fpdf_save.h>
#include <fpdf_searchex.h>
#include <fpdf_text.h>
#include <fpdfview.h>
#include <hb-ot.h>
#include <hb.h>
#include <js.h>
#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unicode/uclean.h>
#include <utf.h>

#if defined(__wasm__)
// A WebAssembly addon has neither an event loop nor threads, so the work that
// goes to the libuv thread pool elsewhere runs on the calling thread instead.
typedef struct {
  void *data;
} uv_work_t;

typedef void (*uv_work_cb)(uv_work_t *req);
typedef void (*uv_after_work_cb)(uv_work_t *req, int status);

// std::set_new_handler
void *
bare_pdfium__set_new_handler(void (*handler)(void)) __asm__("_ZSt15set_new_handlerPFvvE");
#else
#include <uv.h>
#endif

#include <zlib.h>

#if defined(__APPLE__)
#include <mach/mach.h>
#include <mach/vm_map.h>
#endif

#ifndef _WIN32
#include <errno.h>
#include <unistd.h>
#endif

// PDFium is not thread-safe and wants a single process-lifetime init; there is
// no matching destroy — the library lives for the life of the process.
static bool bare_pdfium_initialized = false;

static size_t bare_pdfium_envs = 0;

static size_t bare_pdfium_documents = 0;

#if !defined(__wasm__)
static uv_once_t bare_pdfium_lock_once = UV_ONCE_INIT;
static uv_once_t bare_pdfium_exit_once = UV_ONCE_INIT;
static uv_mutex_t bare_pdfium_lock_mutex;
#endif

// Rendering a page at an absurd scale would allocate gigabytes; cap each side.
static const int BARE_PDFIUM_MAX_DIM = 20000;

static const int64_t BARE_PDFIUM_MAX_PIXELS = 40000000;

// An image object covering less than this fraction of the page is treated as
// decoration (a logo/rule), not content, when classifying a page.
static const double BARE_PDFIUM_MIN_IMAGE_FRACTION = 0.05;

// An extracted image below this pixel size is a spacer/bullet, not a figure.
static const int BARE_PDFIUM_MIN_IMAGE_PX = 8;

#define BARE_PDFIUM_ERRORS(V) \
  V(CLOSED, "CLOSED", "document is closed") \
  V(PAGE_RANGE, "PAGE_RANGE", "page index out of range") \
  V(PAGE, "PAGE", "failed to load page") \
  V(TEXT_PAGE, "PAGE", "failed to load text page") \
  V(LIMIT, "LIMIT", "rendered dimensions exceed limit") \
  V(ABORTED, "ABORTED", "render was aborted") \
  V(IMAGE_LIMIT, "LIMIT", "an image on the page is over 40 megapixels; render the page instead") \
  V(IMAGES_LIMIT, "LIMIT", "the images on the page exceed 160 megapixels; extract fewer or render the page") \
  V(MEMORY, "MEMORY", "failed to allocate bitmap") \
  V(FILE_OPEN, "FILE", "failed to open file") \
  V(FILE_SIZE, "FILE", "failed to size file") \
  V(CREATE, "EDIT", "failed to create document") \
  V(IMPORT, "IMPORT", "failed to import pages") \
  V(SAVE, "SAVE", "failed to save document") \
  V(CONTENT, "EDIT", "failed to write page content") \
  V(STAMP_CREATE, "EDIT", "failed to create watermark text") \
  V(STAMP_SET, "EDIT", "failed to set watermark text") \
  V(STAMP_MEASURE, "EDIT", "failed to measure watermark text") \
  V(STAMP_BOX, "EDIT", "failed to read page box") \
  V(STAMP_INSERT, "EDIT", "failed to insert watermark") \
  V(FORM, "FORM", "failed to load the form") \
  V(FONT_LOAD, "FONT", "failed to load font") \
  V(FONT_UNKNOWN, "FONT", "unknown font") \
  V(ADD_PAGE, "EDIT", "failed to add page") \
  V(DRAW_TEXT, "EDIT", "failed to create text") \
  V(DRAW_RECT, "EDIT", "failed to create rectangle") \
  V(DRAW_LINE, "EDIT", "failed to create line") \
  V(DRAW_LINK, "EDIT", "failed to create link") \
  V(IMAGE, "IMAGE", "failed to load image") \
  V(XOBJECT, "EDIT", "failed to place a page as a form") \
  V(MOVE, "EDIT", "failed to move pages") \
  V(FLATTEN, "EDIT", "failed to flatten page") \
  V(SEARCH, "PAGE", "failed to search the page")

#define V(name, code, message) static const char BARE_PDFIUM_E_##name[] = message;
BARE_PDFIUM_ERRORS(V)
#undef V

static const char *
bare_pdfium__error_code(const char *error) {
#define V(name, code, message) \
  if (error == BARE_PDFIUM_E_##name) return code;
  BARE_PDFIUM_ERRORS(V)
#undef V
  return "PDFIUM";
}

static void
bare_pdfium__throw(js_env_t *env, const char *error) {
  int err = js_throw_error(env, bare_pdfium__error_code(error), error);
  assert(err == 0);
}

static js_value_t *
bare_pdfium__error_value(js_env_t *env, const char *error) {
  int err;
  js_value_t *code, *message, *result;
  err = js_create_string_utf8(env, (const utf8_t *) bare_pdfium__error_code(error), -1, &code);
  assert(err == 0);
  err = js_create_string_utf8(env, (const utf8_t *) error, -1, &message);
  assert(err == 0);
  err = js_create_error(env, code, message, &result);
  assert(err == 0);
  return result;
}

// An open document plus its own copy of the source bytes. FPDF_LoadMemDocument
// does not copy the buffer, so the document owns one and frees it on close.
typedef struct {
  FPDF_DOCUMENT doc;
  void *buf;
  size_t mapped;
  FILE *file;
  FPDF_FILEACCESS access;
  uint8_t *window;
  uint64_t window_start;
  size_t window_len;
  size_t source_len;
  FPDF_FONT *fonts;
  size_t font_count;
  // a font loaded from bytes is cut to its glyphs on save, unless imported pages could share it
  bool own_fonts;
  bool imported;
  // a font whose licence forbids subsetting keeps every font whole
  bool whole_fonts;
  struct bare_pdfium_image_s *images;
  size_t image_count;
  FPDF_PAGE page;
  FPDF_TEXTPAGE text_page;
  int page_index;
  js_env_t *env;
  js_deferred_teardown_t *teardown;
  uint32_t pending;
  bool exiting;
} bare_pdfium_doc_t;

typedef struct bare_pdfium_image_s {
  FPDF_XOBJECT xobject;
  double width;
  double height;
} bare_pdfium_image_t;

static void
bare_pdfium__close_images(bare_pdfium_doc_t *handle) {
  for (size_t i = 0; i < handle->image_count; i++)
    FPDF_CloseXObject(handle->images[i].xobject);
  free(handle->images);
  handle->images = NULL;
  handle->image_count = 0;
}

static void
bare_pdfium__close_fonts(bare_pdfium_doc_t *handle) {
  for (size_t i = 0; i < handle->font_count; i++)
    FPDFFont_Close(handle->fonts[i]);
  free(handle->fonts);
  handle->fonts = NULL;
  handle->font_count = 0;
}

typedef struct {
  int width;
  int height;
  uint8_t *rgba;
  FPDF_BITMAP bitmap;
} bare_pdfium_raster_t;

typedef struct {
  bool set;
  double x, y, width, height;
} bare_pdfium_region_t;

typedef struct {
  uv_work_t req;
  js_env_t *env;
  js_deferred_t *deferred;
  js_ref_t *ref;
  bare_pdfium_doc_t *handle;
  int page_index;
  bool clip;
  double scale;
  bare_pdfium_region_t region;
  uint8_t *abort;
  js_ref_t *abort_ref;
  const char *error;
  unsigned short *text;
  float *boxes;
  size_t units;
  bare_pdfium_raster_t raster;
} bare_pdfium_job_t;

#if !defined(__wasm__)
static void
bare_pdfium__init_lock(void) {
  int err = uv_mutex_init(&bare_pdfium_lock_mutex);
  assert(err == 0);
}
#endif

// Never call into JS while holding the lock: any allocation can run a GC whose finalizers take it.
static void
bare_pdfium__lock(void) {
#if !defined(__wasm__)
  uv_once(&bare_pdfium_lock_once, bare_pdfium__init_lock);
  uv_mutex_lock(&bare_pdfium_lock_mutex);
#endif
}

static void
bare_pdfium__unlock(void) {
#if !defined(__wasm__)
  uv_mutex_unlock(&bare_pdfium_lock_mutex);
#endif
}

#if !defined(__wasm__)
// HarfBuzz asks ICU for its normalizer when it cuts a font to its glyphs, and keeps the pointer, so
// ICU is cleaned up only at exit, after HarfBuzz's own exit handler, which was registered later
static void
bare_pdfium__icu_cleanup(void) {
  u_cleanup();
}

static void
bare_pdfium__on_exit(void) {
  atexit(bare_pdfium__icu_cleanup);
}
#endif

static void
bare_pdfium__ensure_init(void) {
  if (bare_pdfium_initialized) return;
  FPDF_InitLibrary();
  bare_pdfium_initialized = true;
}

static void
bare_pdfium__maybe_destroy(void) {
  if (!bare_pdfium_initialized || bare_pdfium_envs > 0 || bare_pdfium_documents > 0) return;
  FPDF_DestroyLibrary();
  bare_pdfium_initialized = false;
}

static bool
bare_pdfium__trylock(void) {
#if defined(__wasm__)
  return true;
#else
  uv_once(&bare_pdfium_lock_once, bare_pdfium__init_lock);
  return uv_mutex_trylock(&bare_pdfium_lock_mutex) == 0;
#endif
}

static int
bare_pdfium__queue_work(js_env_t *env, uv_work_t *req, uv_work_cb work, uv_after_work_cb done) {
#if defined(__wasm__)
  work(req);
  done(req, 0);
  return 0;
#else
  uv_loop_t *loop;
  int err = js_get_env_loop(env, &loop);
  if (err < 0) return err;

  return uv_queue_work(loop, req, work, done);
#endif
}

static void
bare_pdfium__drop_page(bare_pdfium_doc_t *handle) {
  if (handle->text_page) {
    FPDFText_ClosePage(handle->text_page);
    handle->text_page = NULL;
  }
  if (handle->page) {
    FPDF_ClosePage(handle->page);
    handle->page = NULL;
  }
}

static FPDF_PAGE
bare_pdfium__page(bare_pdfium_doc_t *handle, int page_index) {
  if (handle->page && handle->page_index == page_index) return handle->page;
  FPDF_PAGE page = FPDF_LoadPage(handle->doc, page_index);
  if (page == NULL) return NULL;
  bare_pdfium__drop_page(handle);
  handle->page = page;
  handle->page_index = page_index;
  return page;
}

static FPDF_PAGE
bare_pdfium__page_without_content(bare_pdfium_doc_t *handle, int page_index, bool *kept) {
  *kept = handle->page && handle->page_index == page_index;
  return *kept ? handle->page : FPDF_LoadPageWithoutContent(handle->doc, page_index);
}

static FPDF_TEXTPAGE
bare_pdfium__text_page(bare_pdfium_doc_t *handle, FPDF_PAGE page) {
  if (handle->text_page == NULL) handle->text_page = FPDFText_LoadPage(page);
  return handle->text_page;
}

static void
bare_pdfium__release(bare_pdfium_doc_t *handle) {
  bare_pdfium__drop_page(handle);
  bare_pdfium__close_fonts(handle);
  bare_pdfium__close_images(handle);
  if (handle->doc) {
    FPDF_CloseDocument(handle->doc);
    handle->doc = NULL;
    bare_pdfium_documents--;
    bare_pdfium__maybe_destroy();
  }
}

#if defined(__APPLE__)
static const size_t BARE_PDFIUM_MIN_SHARED_SOURCE = 262144;
static const int BARE_PDFIUM_MAX_SOURCE_REGIONS = 64;

static bool
bare_pdfium__anonymous_memory(vm_address_t start, vm_size_t size) {
  vm_address_t cursor = start;
  vm_address_t end = start + size;
  for (int i = 0; i < BARE_PDFIUM_MAX_SOURCE_REGIONS && cursor < end; i++) {
    vm_address_t address = cursor;
    vm_size_t length = 0;
    vm_region_extended_info_data_t info;
    mach_msg_type_number_t count = VM_REGION_EXTENDED_INFO_COUNT;
    mach_port_t object = MACH_PORT_NULL;
    if (vm_region_64(mach_task_self(), &address, &length, VM_REGION_EXTENDED_INFO, (vm_region_info_t) &info, &count, &object) != KERN_SUCCESS) return false;
    if (address > cursor || info.external_pager || !(info.protection & VM_PROT_READ)) return false;
    cursor = address + length;
  }
  return cursor >= end;
}

static void *
bare_pdfium__share_source(const uint8_t *pdf, size_t len, size_t *mapped) {
  if (len < BARE_PDFIUM_MIN_SHARED_SOURCE) return NULL;
  vm_address_t start = trunc_page((vm_address_t) pdf);
  vm_size_t size = round_page((vm_address_t) pdf + len) - start;
  if (!bare_pdfium__anonymous_memory(start, size)) return NULL;
  vm_address_t target = 0;
  vm_prot_t current, maximum;
  if (vm_remap(mach_task_self(), &target, size, 0, VM_FLAGS_ANYWHERE, mach_task_self(), start, TRUE, &current, &maximum, VM_INHERIT_NONE) != KERN_SUCCESS) return NULL;
  if (!(current & VM_PROT_READ)) {
    vm_deallocate(mach_task_self(), target, size);
    return NULL;
  }
  *mapped = size;
  return (void *) target;
}
#endif

static void *
bare_pdfium__copy_source(const uint8_t *pdf, size_t len, size_t *mapped, const uint8_t **data) {
  *mapped = 0;
#if defined(__APPLE__)
  void *shared = bare_pdfium__share_source(pdf, len, mapped);
  if (shared) {
    *data = (const uint8_t *) shared + ((vm_address_t) pdf - trunc_page((vm_address_t) pdf));
    return shared;
  }
#endif
  void *copy = malloc(len == 0 ? 1 : len);
  if (copy) memcpy(copy, pdf, len);
  *data = copy;
  return copy;
}

static void
bare_pdfium__free_source(void *source, size_t mapped) {
#if defined(__APPLE__)
  if (mapped) {
    vm_deallocate(mach_task_self(), (vm_address_t) source, mapped);
    return;
  }
#endif
  free(source);
}

static void
bare_pdfium__release_files(bare_pdfium_doc_t *handle) {
  if (handle->file) {
    fclose(handle->file);
    handle->file = NULL;
  }
  free(handle->window);
  handle->window = NULL;
  handle->window_len = 0;
  bare_pdfium__free_source(handle->buf, handle->mapped);
  handle->buf = NULL;
  handle->mapped = 0;
}

static void
bare_pdfium__settle_teardown(bare_pdfium_doc_t *handle) {
  if (handle->teardown == NULL || handle->pending > 0) return;
  if (handle->doc && !handle->exiting) return;

  if (handle->exiting) {
    bare_pdfium__lock();
    bare_pdfium__release(handle);
    bare_pdfium__unlock();
    bare_pdfium__release_files(handle);
  }

#if !defined(__wasm__)
  js_deferred_teardown_t *teardown = handle->teardown;
  handle->teardown = NULL;
  int err = js_finish_deferred_teardown_callback(teardown);
  assert(err == 0);
#endif
}

#if !defined(__wasm__)
static void
bare_pdfium__on_teardown(js_deferred_teardown_t *teardown, void *data) {
  bare_pdfium_doc_t *handle = (bare_pdfium_doc_t *) data;
  handle->exiting = true;
  bare_pdfium__settle_teardown(handle);
}
#endif

typedef struct {
  uv_work_t req;
  bare_pdfium_doc_t *handle;
} bare_pdfium_release_t;

static void
bare_pdfium__release_work(uv_work_t *req) {
  bare_pdfium_release_t *release = (bare_pdfium_release_t *) req->data;
  bare_pdfium__lock();
  bare_pdfium__release(release->handle);
  bare_pdfium__unlock();
}

static void
bare_pdfium__release_done(uv_work_t *req, int status) {
  bare_pdfium_release_t *release = (bare_pdfium_release_t *) req->data;
  bare_pdfium__release_files(release->handle);
  free(release->handle);
  free(release);
}

static void
bare_pdfium__on_doc_finalize(js_env_t *env, void *data, void *finalize_hint) {
  int err;
  bare_pdfium_doc_t *handle = (bare_pdfium_doc_t *) data;

#if !defined(__wasm__)
  if (handle->teardown) {
    err = js_finish_deferred_teardown_callback(handle->teardown);
    assert(err == 0);
    handle->teardown = NULL;
  }
#endif

  if (handle->doc == NULL && handle->font_count == 0 && handle->image_count == 0) {
    bare_pdfium__release_files(handle);
    free(handle);
    return;
  }

  if (bare_pdfium__trylock()) {
    bare_pdfium__release(handle);
    bare_pdfium__unlock();
    bare_pdfium__release_files(handle);
    free(handle);
    return;
  }

  bare_pdfium_release_t *release = malloc(sizeof(bare_pdfium_release_t));
  release->req.data = release;
  release->handle = handle;
  err = bare_pdfium__queue_work(env, &release->req, bare_pdfium__release_work, bare_pdfium__release_done);
  assert(err == 0);
}

static js_value_t *
bare_pdfium__wrap_doc(js_env_t *env, bare_pdfium_doc_t *handle) {
  int err;
  handle->env = env;
#if !defined(__wasm__)
  err = js_add_deferred_teardown_callback(env, bare_pdfium__on_teardown, handle, &handle->teardown);
  assert(err == 0);
#endif
  js_value_t *external;
  err = js_create_external(env, handle, bare_pdfium__on_doc_finalize, NULL, &external);
  assert(err == 0);
  return external;
}

static const size_t BARE_PDFIUM_WINDOW = 32768;

static bool
bare_pdfium__read_at(FILE *file, uint64_t position, unsigned char *buf, size_t size) {
#ifdef _WIN32
  if (_fseeki64(file, (int64_t) position, SEEK_SET) != 0) return false;
  return fread(buf, 1, size, file) == size;
#else
  int fd = fileno(file);
  size_t done = 0;
  while (done < size) {
    ssize_t n = pread(fd, buf + done, size - done, (off_t) (position + done));
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) return false;
    done += (size_t) n;
  }
  return true;
#endif
}

static int64_t
bare_pdfium__file_size(FILE *file) {
#ifdef _WIN32
  if (_fseeki64(file, 0, SEEK_END) != 0) return -1;
  int64_t size = _ftelli64(file);
#else
  if (fseeko(file, 0, SEEK_END) != 0) return -1;
  off_t size = ftello(file);
#endif
  return (int64_t) size;
}

static int
bare_pdfium__get_block(void *param, unsigned long position, unsigned char *buf, unsigned long size) {
  bare_pdfium_doc_t *handle = (bare_pdfium_doc_t *) param;
  uint64_t length = handle->access.m_FileLen;
  if (position > length || size > length - position) return 0;
  if (size == 0) return 1;
  if (size >= BARE_PDFIUM_WINDOW) return bare_pdfium__read_at(handle->file, position, buf, size) ? 1 : 0;

  if (handle->window_len == 0 || position < handle->window_start || position + size > handle->window_start + handle->window_len) {
    if (handle->window == NULL) handle->window = malloc(BARE_PDFIUM_WINDOW);
    if (handle->window == NULL) return bare_pdfium__read_at(handle->file, position, buf, size) ? 1 : 0;
    uint64_t start = position - position % BARE_PDFIUM_WINDOW;
    if (position + size > start + BARE_PDFIUM_WINDOW) start = position;
    size_t len = length - start < BARE_PDFIUM_WINDOW ? (size_t) (length - start) : BARE_PDFIUM_WINDOW;
    handle->window_len = 0;
    if (!bare_pdfium__read_at(handle->file, start, handle->window, len)) return 0;
    handle->window_start = start;
    handle->window_len = len;
  }

  memcpy(buf, handle->window + (position - handle->window_start), size);
  return 1;
}

static double *
bare_pdfium__doubles(js_env_t *env, js_value_t *value) {
  void *data;
  int err = js_get_typedarray_info(env, value, NULL, &data, NULL, NULL, NULL);
  assert(err == 0);
  return (double *) data;
}

static js_value_t *
bare_pdfium__typedarray(js_env_t *env, js_typedarray_type_t type, size_t element_size, size_t len, void **data) {
  int err;
  js_value_t *buffer, *result;
  err = js_create_arraybuffer(env, len * element_size, data, &buffer);
  assert(err == 0);
  err = js_create_typedarray(env, type, len, buffer, 0, &result);
  assert(err == 0);
  return result;
}

static bare_pdfium_doc_t *
bare_pdfium__handle(js_env_t *env, js_value_t *value) {
  bare_pdfium_doc_t *handle = NULL;
  if (js_get_value_external(env, value, (void **) &handle) != 0) return NULL;
  return handle;
}

static bool
bare_pdfium__usable(js_env_t *env, bare_pdfium_doc_t *handle) {
  if (handle && handle->doc) return true;
  bare_pdfium__throw(env, BARE_PDFIUM_E_CLOSED);
  return false;
}

static void
bare_pdfium__set_int(js_env_t *env, js_value_t *object, const char *name, int64_t value) {
  int err;
  js_value_t *val;
  err = js_create_int64(env, value, &val);
  assert(err == 0);
  err = js_set_named_property(env, object, name, val);
  assert(err == 0);
}

static void
bare_pdfium__finalize_buffer(js_env_t *env, void *data, void *finalize_hint) {
  free(data);
}

static void
bare_pdfium__finalize_bitmap(js_env_t *env, void *data, void *finalize_hint) {
  FPDFBitmap_Destroy((FPDF_BITMAP) finalize_hint);
}

// Hands the raster's pixels to the returned arraybuffer, which frees them once collected.
static js_value_t *
bare_pdfium__raster_result(js_env_t *env, bare_pdfium_raster_t *raster) {
  int err;

  js_value_t *result;
  err = js_create_object(env, &result);
  assert(err == 0);

  bare_pdfium__set_int(env, result, "width", raster->width);
  bare_pdfium__set_int(env, result, "height", raster->height);

  size_t len = (size_t) raster->width * (size_t) raster->height * 4;

  js_value_t *buffer;
  if (raster->bitmap) {
    err = js_create_external_arraybuffer(env, raster->rgba, len, bare_pdfium__finalize_bitmap, raster->bitmap, &buffer);
  } else {
    err = js_create_external_arraybuffer(env, raster->rgba, len, bare_pdfium__finalize_buffer, NULL, &buffer);
  }
  assert(err == 0);
  raster->rgba = NULL;

  err = js_set_named_property(env, result, "data", buffer);
  assert(err == 0);

  return result;
}

static void
bare_pdfium__throw_load_error(js_env_t *env, unsigned long code) {
  const char *name;
  const char *message;
  switch (code) {
  case FPDF_ERR_FILE:
    name = "FILE", message = "failed to load PDF: file not found or could not be opened";
    break;
  case FPDF_ERR_FORMAT:
    name = "FORMAT", message = "failed to load PDF: not a PDF or corrupted";
    break;
  case FPDF_ERR_PASSWORD:
    name = "PASSWORD", message = "password required or incorrect";
    break;
  case FPDF_ERR_SECURITY:
    name = "SECURITY", message = "failed to load PDF: unsupported security scheme";
    break;
  case FPDF_ERR_PAGE:
    name = "PAGE", message = "failed to load PDF: page not found or content error";
    break;
  default:
    name = "UNKNOWN", message = "failed to load PDF";
    break;
  }
  int err = js_throw_error(env, name, message);
  assert(err == 0);
}

static FPDF_BOOL
bare_pdfium__need_to_pause(IFSDK_PAUSE *pause) {
  return __atomic_load_n((uint8_t *) pause->user, __ATOMIC_RELAXED) != 0;
}

static const char *
bare_pdfium__render_page(bare_pdfium_doc_t *handle, int page_index, double scale, const bare_pdfium_region_t *region, uint8_t *abort, bare_pdfium_raster_t *result) {
  if (abort && __atomic_load_n(abort, __ATOMIC_RELAXED)) return BARE_PDFIUM_E_ABORTED;

  FPDF_PAGE page = bare_pdfium__page(handle, page_index);
  if (page == NULL) return BARE_PDFIUM_E_PAGE;

  // PDF user-space units are points (1/72"); scale maps them to device pixels.
  double page_width = FPDF_GetPageWidth(page);
  double page_height = FPDF_GetPageHeight(page);
  double full_width = fmax(1, round(page_width * scale));
  double full_height = fmax(1, round(page_height * scale));
  double width = full_width, height = full_height, start_x = 0, start_y = 0;
  if (region && region->set) {
    width = fmax(1, round(region->width * scale));
    height = fmax(1, round(region->height * scale));
    start_x = -round(region->x * scale);
    start_y = -round((page_height - region->y - region->height) * scale);
  }

  if (width > BARE_PDFIUM_MAX_DIM || height > BARE_PDFIUM_MAX_DIM || width * height > BARE_PDFIUM_MAX_PIXELS || full_width > INT32_MAX / 2 || full_height > INT32_MAX / 2 || fabs(start_x) > INT32_MAX / 2 || fabs(start_y) > INT32_MAX / 2) {
    return BARE_PDFIUM_E_LIMIT;
  }

  int stride = (int) width * 4;
  uint8_t *rgba = malloc((size_t) stride * (size_t) height);
  FPDF_BITMAP bitmap = rgba ? FPDFBitmap_CreateEx((int) width, (int) height, FPDFBitmap_BGRA, rgba, stride) : NULL;
  if (bitmap == NULL) {
    free(rgba);
    return BARE_PDFIUM_E_MEMORY;
  }

  // Paint white first: a page with no background renders onto transparency,
  // and a vision model reads a transparent PNG as a black rectangle.
  memset(rgba, 0xff, (size_t) stride * (size_t) height);
  int flags = FPDF_ANNOT | FPDF_REVERSE_BYTE_ORDER;
  bool aborted = false;
  if (abort) {
    IFSDK_PAUSE pause = {.version = 1, .NeedToPauseNow = bare_pdfium__need_to_pause, .user = abort};
    int status = FPDF_RenderPageBitmap_Start(bitmap, page, (int) start_x, (int) start_y, (int) full_width, (int) full_height, 0, flags, &pause);
    while (status == FPDF_RENDER_TOBECONTINUED && !(aborted = __atomic_load_n(abort, __ATOMIC_RELAXED))) {
      status = FPDF_RenderPage_Continue(page, &pause);
    }
    FPDF_RenderPage_Close(page);
  } else {
    FPDF_RenderPageBitmap(bitmap, page, (int) start_x, (int) start_y, (int) full_width, (int) full_height, 0, flags);
  }

  bare_pdfium__drop_page(handle);
  FPDFBitmap_Destroy(bitmap);

  if (aborted) {
    free(rgba);
    return BARE_PDFIUM_E_ABORTED;
  }

  result->width = (int) width;
  result->height = (int) height;
  result->rgba = rgba;
  result->bitmap = NULL;
  return NULL;
}

static bare_pdfium_region_t
bare_pdfium__region(js_env_t *env, js_value_t *value) {
  bare_pdfium_region_t region = {0};
  js_value_type_t type;
  int err = js_typeof(env, value, &type);
  assert(err == 0);
  if (type != js_object) return region;
  const char *names[4] = {"x", "y", "width", "height"};
  double *fields[4] = {&region.x, &region.y, &region.width, &region.height};
  for (int i = 0; i < 4; i++) {
    js_value_t *field;
    err = js_get_named_property(env, value, names[i], &field);
    assert(err == 0);
    err = js_get_value_double(env, field, fields[i]);
    assert(err == 0);
  }
  region.set = true;
  return region;
}

static const char *
bare_pdfium__page_text(bare_pdfium_doc_t *handle, int page_index, bool clip, unsigned short **text, size_t *units) {
  FPDF_PAGE page = bare_pdfium__page(handle, page_index);
  if (page == NULL) return BARE_PDFIUM_E_PAGE;

  FPDF_TEXTPAGE text_page = bare_pdfium__text_page(handle, page);
  if (text_page == NULL) return BARE_PDFIUM_E_TEXT_PAGE;

  *text = NULL;
  *units = 0;

  FS_RECTF box;
  if (clip && FPDF_GetPageBoundingBox(page, &box)) {
    int count = FPDFText_GetBoundedText(text_page, box.left, box.top, box.right, box.bottom, NULL, 0);
    if (count > 0) {
      *text = malloc((size_t) (count + 1) * sizeof(unsigned short));
      if (*text == NULL) return BARE_PDFIUM_E_MEMORY;
      int written = FPDFText_GetBoundedText(text_page, box.left, box.top, box.right, box.bottom, *text, count + 1);
      *units = written > count ? (size_t) count : (size_t) (written > 0 ? written : 0);
      for (size_t i = 0; i < *units; i++) {
        if ((*text)[i] == 0x0002) (*text)[i] = 0xfffe;
      }
    }
  } else {
    int char_count = FPDFText_CountChars(text_page);
    if (char_count > 0) {
      *text = malloc((size_t) (char_count + 1) * sizeof(unsigned short));
      if (*text == NULL) return BARE_PDFIUM_E_MEMORY;
      int written = FPDFText_GetText(text_page, 0, char_count, *text);
      *units = written > 0 ? (size_t) (written - 1) : 0;
    }
  }

  return NULL;
}

static js_value_t *
bare_pdfium__text_result(js_env_t *env, const unsigned short *text, size_t units) {
  js_value_t *result;
  int err = units
              ? js_create_string_utf16le(env, (const utf16_t *) text, units, &result)
              : js_create_string_utf8(env, (const utf8_t *) "", 0, &result);
  assert(err == 0);
  return result;
}

typedef struct {
  unsigned short *text;
  size_t units;
} bare_pdfium_string_t;

#define BARE_PDFIUM_STRING_UNITS 128

typedef struct {
  unsigned short units[BARE_PDFIUM_STRING_UNITS];
  unsigned short *heap;
} bare_pdfium_string_buffer_t;

typedef unsigned long (*bare_pdfium_string_fn)(void *context, void *buffer, unsigned long bytes);

static bare_pdfium_string_t
bare_pdfium__read_string(bare_pdfium_string_buffer_t *buffer, bare_pdfium_string_fn fn, void *context) {
  buffer->heap = NULL;
  unsigned short *text = buffer->units;
  unsigned long bytes = fn(context, text, sizeof(buffer->units));
  if (bytes > sizeof(buffer->units)) {
    text = buffer->heap = malloc(bytes);
    if (text == NULL) return (bare_pdfium_string_t){NULL, 0};
    bytes = fn(context, text, bytes);
  }
  if (bytes <= 2) return (bare_pdfium_string_t){NULL, 0};
  return (bare_pdfium_string_t){text, bytes / 2 - 1};
}

typedef struct {
  unsigned short *units;
  size_t count;
  size_t capacity;
  bool failed;
} bare_pdfium_text_t;

static void
bare_pdfium__text_append(bare_pdfium_text_t *text, const unsigned short *units, size_t count) {
  if (text->failed || count == 0) return;
  if (text->count + count > text->capacity) {
    size_t capacity = text->capacity ? text->capacity : 256;
    while (capacity < text->count + count)
      capacity *= 2;
    unsigned short *grown = realloc(text->units, capacity * sizeof(unsigned short));
    if (grown == NULL) {
      text->failed = true;
      return;
    }
    text->units = grown;
    text->capacity = capacity;
  }
  memcpy(text->units + text->count, units, count * sizeof(unsigned short));
  text->count += count;
}

static js_value_t *
bare_pdfium__text_value(js_env_t *env, const bare_pdfium_text_t *text) {
  return bare_pdfium__text_result(env, text->units, text->count);
}

static js_value_t *
bare_pdfium_open(js_env_t *env, js_callback_info_t *info) {
  int err;

  size_t argc = 2;
  js_value_t *argv[2];

  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  assert(argc == 2);

  uint8_t *pdf;
  size_t len;
  // WebAssembly gets a copy of the bytes, which may not fit its memory
  err = js_get_typedarray_info(env, argv[0], NULL, (void **) &pdf, &len, NULL, NULL);
  if (err < 0) return NULL;

  // an empty string means no password
  char password[256];
  size_t password_len = 0;
  err = js_get_value_string_utf8(
    env, argv[1], (utf8_t *) password, sizeof(password), &password_len
  );
  assert(err == 0);
  password[password_len < sizeof(password) ? password_len : sizeof(password) - 1] = '\0';

  size_t mapped;
  const uint8_t *data;
  void *copy = bare_pdfium__copy_source(pdf, len, &mapped, &data);
  if (copy == NULL) {
    bare_pdfium__throw(env, BARE_PDFIUM_E_MEMORY);
    return NULL;
  }

  bare_pdfium__lock();
  bare_pdfium__ensure_init();
  FPDF_DOCUMENT doc =
    FPDF_LoadMemDocument(data, (int) len, password_len ? password : NULL);
  unsigned long code = doc == NULL ? FPDF_GetLastError() : FPDF_ERR_SUCCESS;
  if (doc) bare_pdfium_documents++;
  bare_pdfium__unlock();

  if (doc == NULL) {
    bare_pdfium__free_source(copy, mapped);
    bare_pdfium__throw_load_error(env, code);
    return NULL;
  }

  bare_pdfium_doc_t *handle = calloc(1, sizeof(bare_pdfium_doc_t));
  handle->doc = doc;
  handle->buf = copy;
  handle->mapped = mapped;
  handle->file = NULL;
  handle->source_len = len;

  return bare_pdfium__wrap_doc(env, handle);
}

static js_value_t *
bare_pdfium_open_file(js_env_t *env, js_callback_info_t *info) {
  int err;

  size_t argc = 2;
  js_value_t *argv[2];

  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  assert(argc == 2);

  size_t path_len = 0;
  err = js_get_value_string_utf8(env, argv[0], NULL, 0, &path_len);
  assert(err == 0);
  char *path = malloc(path_len + 1);
  err = js_get_value_string_utf8(env, argv[0], (utf8_t *) path, path_len + 1, &path_len);
  assert(err == 0);
  path[path_len] = '\0';

  char password[256];
  size_t password_len = 0;
  err = js_get_value_string_utf8(
    env, argv[1], (utf8_t *) password, sizeof(password), &password_len
  );
  assert(err == 0);
  password[password_len < sizeof(password) ? password_len : sizeof(password) - 1] = '\0';

  FILE *file = fopen(path, "rb");
  free(path);
  if (file == NULL) {
    bare_pdfium__throw(env, BARE_PDFIUM_E_FILE_OPEN);
    return NULL;
  }
  setvbuf(file, NULL, _IONBF, 0);

  int64_t size = bare_pdfium__file_size(file);
  if (size < 0) {
    fclose(file);
    bare_pdfium__throw(env, BARE_PDFIUM_E_FILE_SIZE);
    return NULL;
  }

  bare_pdfium_doc_t *handle = calloc(1, sizeof(bare_pdfium_doc_t));
  handle->doc = NULL;
  handle->buf = NULL;
  handle->file = file;
  handle->source_len = (size_t) size;
  handle->access.m_FileLen = (unsigned long) size;
  handle->access.m_GetBlock = bare_pdfium__get_block;
  handle->access.m_Param = handle;

  bare_pdfium__lock();
  bare_pdfium__ensure_init();
  handle->doc = FPDF_LoadCustomDocument(&handle->access, password_len ? password : NULL);
  unsigned long code = handle->doc == NULL ? FPDF_GetLastError() : FPDF_ERR_SUCCESS;
  if (handle->doc) bare_pdfium_documents++;
  bare_pdfium__unlock();

  if (handle->doc == NULL) {
    fclose(file);
    free(handle->window);
    free(handle);
    bare_pdfium__throw_load_error(env, code);
    return NULL;
  }

  return bare_pdfium__wrap_doc(env, handle);
}

static js_value_t *
bare_pdfium_close(js_env_t *env, js_callback_info_t *info) {
  int err;

  size_t argc = 1;
  js_value_t *argv[1];

  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  bare_pdfium_doc_t *handle = bare_pdfium__handle(env, argv[0]);

  bare_pdfium__lock();
  bare_pdfium__release(handle);
  bare_pdfium__unlock();
  bare_pdfium__release_files(handle);
  bare_pdfium__settle_teardown(handle);

  return NULL;
}

static js_value_t *
bare_pdfium_page_count(js_env_t *env, js_callback_info_t *info) {
  int err;

  size_t argc = 1;
  js_value_t *argv[1];

  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  bare_pdfium_doc_t *handle = bare_pdfium__handle(env, argv[0]);
  if (!bare_pdfium__usable(env, handle)) return NULL;

  bare_pdfium__lock();
  int count = FPDF_GetPageCount(handle->doc);
  bare_pdfium__unlock();

  js_value_t *result;
  err = js_create_int64(env, count, &result);
  assert(err == 0);

  return result;
}

static js_value_t *
bare_pdfium_page_size(js_env_t *env, js_callback_info_t *info) {
  int err;

  size_t argc = 3;
  js_value_t *argv[3];

  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  bare_pdfium_doc_t *handle = bare_pdfium__handle(env, argv[0]);
  if (!bare_pdfium__usable(env, handle)) return NULL;

  int64_t page_index;
  err = js_get_value_int64(env, argv[1], &page_index);
  assert(err == 0);

  FS_SIZEF size;
  bare_pdfium__lock();
  bool found = FPDF_GetPageSizeByIndexF(handle->doc, (int) page_index, &size);
  bare_pdfium__unlock();
  if (!found) {
    bare_pdfium__throw(env, BARE_PDFIUM_E_PAGE);
    return NULL;
  }

  double *out = bare_pdfium__doubles(env, argv[2]);
  out[0] = size.width;
  out[1] = size.height;

  return NULL;
}

static const int BARE_PDFIUM_MAX_FORM_DEPTH = 32;

typedef struct {
  double a, b, c, d, e, f;
} bare_pdfium_matrix_t;

typedef struct {
  double left, bottom, right, top;
} bare_pdfium_box_t;

typedef bool (*bare_pdfium_visit_fn)(FPDF_PAGEOBJECT object, int type, const bare_pdfium_box_t *box, void *context);

static bare_pdfium_matrix_t
bare_pdfium__concat(const FS_MATRIX *inner, const bare_pdfium_matrix_t *outer) {
  return (bare_pdfium_matrix_t){
    .a = inner->a * outer->a + inner->b * outer->c,
    .b = inner->a * outer->b + inner->b * outer->d,
    .c = inner->c * outer->a + inner->d * outer->c,
    .d = inner->c * outer->b + inner->d * outer->d,
    .e = inner->e * outer->a + inner->f * outer->c + outer->e,
    .f = inner->e * outer->b + inner->f * outer->d + outer->f,
  };
}

static bool
bare_pdfium__object_box(FPDF_PAGEOBJECT object, const bare_pdfium_matrix_t *m, bare_pdfium_box_t *box) {
  float left, bottom, right, top;
  if (!FPDFPageObj_GetBounds(object, &left, &bottom, &right, &top)) return false;
  double xs[4] = {left, right, left, right};
  double ys[4] = {bottom, bottom, top, top};
  for (int i = 0; i < 4; i++) {
    double x = m->a * xs[i] + m->c * ys[i] + m->e;
    double y = m->b * xs[i] + m->d * ys[i] + m->f;
    if (i == 0 || x < box->left) box->left = x;
    if (i == 0 || x > box->right) box->right = x;
    if (i == 0 || y < box->bottom) box->bottom = y;
    if (i == 0 || y > box->top) box->top = y;
  }
  return true;
}

// drawn under 8pt across, an image is a rule or a sliver; extractImages skips it once rendered
static bool
bare_pdfium__drawn_image(const bare_pdfium_box_t *box) {
  return box->right - box->left >= BARE_PDFIUM_MIN_IMAGE_PX && box->top - box->bottom >= BARE_PDFIUM_MIN_IMAGE_PX;
}

static bool
bare_pdfium__visit_objects(FPDF_PAGE page, FPDF_PAGEOBJECT form, const bare_pdfium_matrix_t *m, int depth, bare_pdfium_visit_fn fn, void *context) {
  int count = form ? FPDFFormObj_CountObjects(form) : FPDFPage_CountObjects(page);
  for (int i = 0; i < count; i++) {
    FPDF_PAGEOBJECT object = form ? FPDFFormObj_GetObject(form, (unsigned long) i) : FPDFPage_GetObject(page, i);
    if (object == NULL) continue;
    int type = FPDFPageObj_GetType(object);
    if (type == FPDF_PAGEOBJ_FORM) {
      FS_MATRIX inner;
      if (depth >= BARE_PDFIUM_MAX_FORM_DEPTH || !FPDFPageObj_GetMatrix(object, &inner)) continue;
      bare_pdfium_matrix_t nested = bare_pdfium__concat(&inner, m);
      if (!bare_pdfium__visit_objects(page, object, &nested, depth + 1, fn, context)) return false;
      continue;
    }
    bare_pdfium_box_t box;
    bool bounded = bare_pdfium__object_box(object, m, &box);
    if (!fn(object, type, bounded ? &box : NULL, context)) return false;
  }
  return true;
}

static void
bare_pdfium__visit_page(FPDF_PAGE page, bare_pdfium_visit_fn fn, void *context) {
  bare_pdfium_matrix_t identity = {1, 0, 0, 1, 0, 0};
  bare_pdfium__visit_objects(page, NULL, &identity, 0, fn, context);
}

typedef struct {
  double page_area;
  double image_area;
  bool has_image;
  bool has_text;
} bare_pdfium_flags_t;

static bool
bare_pdfium__flag_object(FPDF_PAGEOBJECT object, int type, const bare_pdfium_box_t *box, void *context) {
  bare_pdfium_flags_t *flags = (bare_pdfium_flags_t *) context;
  if (type == FPDF_PAGEOBJ_TEXT && box && (box->right > box->left || box->top > box->bottom)) {
    flags->has_text = true;
  } else if (type == FPDF_PAGEOBJ_IMAGE && !flags->has_image && (box == NULL || bare_pdfium__drawn_image(box))) {
    // summed, so a figure sliced into tiles counts as the one picture it is
    flags->image_area += box ? (box->right - box->left) * (box->top - box->bottom) : 0;
    if (box == NULL || flags->page_area <= 0 || flags->image_area >= BARE_PDFIUM_MIN_IMAGE_FRACTION * flags->page_area) {
      flags->has_image = true;
    }
  }
  return !(flags->has_text && flags->has_image);
}

static js_value_t *
bare_pdfium_page_flags(js_env_t *env, js_callback_info_t *info) {
  int err;

  size_t argc = 2;
  js_value_t *argv[2];

  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  bare_pdfium_doc_t *handle = bare_pdfium__handle(env, argv[0]);
  if (!bare_pdfium__usable(env, handle)) return NULL;

  int64_t page_index;
  err = js_get_value_int64(env, argv[1], &page_index);
  assert(err == 0);

  bare_pdfium__lock();

  FPDF_PAGE page = bare_pdfium__page(handle, (int) page_index);
  if (page == NULL) {
    bare_pdfium__unlock();
    bare_pdfium__throw(env, BARE_PDFIUM_E_PAGE);
    return NULL;
  }

  bare_pdfium_flags_t flags = {.page_area = FPDF_GetPageWidth(page) * FPDF_GetPageHeight(page)};
  bare_pdfium__visit_page(page, bare_pdfium__flag_object, &flags);

  bare_pdfium__unlock();

  js_value_t *result;
  err = js_create_uint32(env, (flags.has_image ? 1 : 0) | (flags.has_text ? 2 : 0), &result);
  assert(err == 0);

  return result;
}

static js_value_t *
bare_pdfium_render(js_env_t *env, js_callback_info_t *info) {
  int err;

  size_t argc = 4;
  js_value_t *argv[4];

  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  bare_pdfium_doc_t *handle = bare_pdfium__handle(env, argv[0]);
  if (!bare_pdfium__usable(env, handle)) return NULL;

  int64_t page_index;
  err = js_get_value_int64(env, argv[1], &page_index);
  assert(err == 0);

  double scale;
  err = js_get_value_double(env, argv[2], &scale);
  assert(err == 0);

  bare_pdfium_region_t region = bare_pdfium__region(env, argv[3]);

  bare_pdfium_raster_t raster;
  bare_pdfium__lock();
  const char *error = bare_pdfium__render_page(handle, (int) page_index, scale, &region, NULL, &raster);
  bare_pdfium__unlock();

  if (error) {
    bare_pdfium__throw(env, error);
    return NULL;
  }

  return bare_pdfium__raster_result(env, &raster);
}

typedef struct {
  FPDF_PAGEOBJECT *objects;
  bare_pdfium_box_t *boxes;
  size_t count;
  size_t capacity;
  bool failed;
} bare_pdfium_found_t;

static bool
bare_pdfium__collect_image(FPDF_PAGEOBJECT object, int type, const bare_pdfium_box_t *box, void *context) {
  bare_pdfium_found_t *found = (bare_pdfium_found_t *) context;
  if (type != FPDF_PAGEOBJ_IMAGE) return true;
  if (found->count == found->capacity) {
    size_t capacity = found->capacity ? found->capacity * 2 : 8;
    FPDF_PAGEOBJECT *objects = realloc(found->objects, capacity * sizeof(FPDF_PAGEOBJECT));
    if (objects) found->objects = objects;
    bare_pdfium_box_t *boxes = objects ? realloc(found->boxes, capacity * sizeof(bare_pdfium_box_t)) : NULL;
    if (boxes) found->boxes = boxes;
    if (objects == NULL || boxes == NULL) {
      found->failed = true;
      return false;
    }
    found->capacity = capacity;
  }
  found->objects[found->count] = object;
  found->boxes[found->count] = box ? *box : (bare_pdfium_box_t){0, 0, 0, 0};
  found->count++;
  return true;
}

static void
bare_pdfium__box_numbers(const bare_pdfium_box_t *box, double *out) {
  out[0] = round(box->left * 1000) / 1000;
  out[1] = round(box->bottom * 1000) / 1000;
  out[2] = round((box->right - box->left) * 1000) / 1000;
  out[3] = round((box->top - box->bottom) * 1000) / 1000;
}

static js_value_t *
bare_pdfium__boxes_value(js_env_t *env, const bare_pdfium_box_t *boxes, size_t count) {
  void *data;
  js_value_t *result = bare_pdfium__typedarray(env, js_float64array, sizeof(double), count * 4, &data);
  for (size_t i = 0; i < count; i++)
    bare_pdfium__box_numbers(&boxes[i], (double *) data + i * 4);
  return result;
}

static js_value_t *
bare_pdfium__box_value(js_env_t *env, const bare_pdfium_box_t *box) {
  int err;
  js_value_t *result;
  err = js_create_object(env, &result);
  assert(err == 0);
  double values[4] = {box->left, box->bottom, box->right - box->left, box->top - box->bottom};
  for (int i = 0; i < 4; i++)
    values[i] = round(values[i] * 1000) / 1000;
  const char *names[4] = {"x", "y", "width", "height"};
  for (int i = 0; i < 4; i++) {
    js_value_t *value;
    err = js_create_double(env, values[i], &value);
    assert(err == 0);
    err = js_set_named_property(env, result, names[i], value);
    assert(err == 0);
  }
  return result;
}

static js_value_t *
bare_pdfium_image_bounds(js_env_t *env, js_callback_info_t *info) {
  int err;

  size_t argc = 2;
  js_value_t *argv[2];

  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  bare_pdfium_doc_t *handle = bare_pdfium__handle(env, argv[0]);
  if (!bare_pdfium__usable(env, handle)) return NULL;

  int64_t page_index;
  err = js_get_value_int64(env, argv[1], &page_index);
  assert(err == 0);

  bare_pdfium__lock();

  FPDF_PAGE page = bare_pdfium__page(handle, (int) page_index);
  if (page == NULL) {
    bare_pdfium__unlock();
    bare_pdfium__throw(env, BARE_PDFIUM_E_PAGE);
    return NULL;
  }

  bare_pdfium_found_t found = {0};
  bare_pdfium__visit_page(page, bare_pdfium__collect_image, &found);
  size_t count = 0;
  for (size_t i = 0; !found.failed && i < found.count; i++) {
    const bare_pdfium_box_t *box = &found.boxes[i];
    if (bare_pdfium__drawn_image(box)) found.boxes[count++] = *box;
  }

  bare_pdfium__unlock();

  free(found.objects);

  if (found.failed) {
    free(found.boxes);
    bare_pdfium__throw(env, BARE_PDFIUM_E_MEMORY);
    return NULL;
  }

  void *data;
  js_value_t *result = bare_pdfium__typedarray(env, js_float64array, sizeof(double), count * 4, &data);
  for (size_t i = 0; i < count; i++)
    bare_pdfium__box_numbers(&found.boxes[i], (double *) data + i * 4);

  free(found.boxes);

  return result;
}

static js_value_t *
bare_pdfium_extract_images(js_env_t *env, js_callback_info_t *info) {
  int err;

  size_t argc = 2;
  js_value_t *argv[2];

  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  bare_pdfium_doc_t *handle = bare_pdfium__handle(env, argv[0]);
  if (!bare_pdfium__usable(env, handle)) return NULL;

  int64_t page_index;
  err = js_get_value_int64(env, argv[1], &page_index);
  assert(err == 0);

  bare_pdfium__lock();

  FPDF_PAGE page = bare_pdfium__page(handle, (int) page_index);
  if (page == NULL) {
    bare_pdfium__unlock();
    bare_pdfium__throw(env, BARE_PDFIUM_E_PAGE);
    return NULL;
  }

  bare_pdfium_found_t found = {0};
  bare_pdfium__visit_page(page, bare_pdfium__collect_image, &found);
  bare_pdfium_raster_t *images = found.count > 0 ? malloc(sizeof(bare_pdfium_raster_t) * found.count) : NULL;
  bare_pdfium_box_t *boxes = found.count > 0 ? malloc(sizeof(bare_pdfium_box_t) * found.count) : NULL;
  const char *error = found.failed || (found.count > 0 && (images == NULL || boxes == NULL)) ? BARE_PDFIUM_E_MEMORY : NULL;
  uint32_t count = 0;
  int64_t total = 0;
  for (size_t i = 0; error == NULL && i < found.count; i++) {
    FPDF_PAGEOBJECT object = found.objects[i];

    unsigned int source_width = 0, source_height = 0;
    if (!FPDFImageObj_GetImagePixelSize(object, &source_width, &source_height)) continue;
    int64_t source_pixels = (int64_t) source_width * source_height;
    if (source_pixels > BARE_PDFIUM_MAX_PIXELS) {
      error = BARE_PDFIUM_E_IMAGE_LIMIT;
      break;
    }

    FPDF_BITMAP bitmap = FPDFImageObj_GetRenderedBitmapRGBA(handle->doc, page, object);
    if (bitmap == NULL) continue;

    int64_t pixels = (int64_t) FPDFBitmap_GetWidth(bitmap) * FPDFBitmap_GetHeight(bitmap);
    total += pixels;
    if (pixels > BARE_PDFIUM_MAX_PIXELS || total > BARE_PDFIUM_MAX_PIXELS * 4) {
      FPDFBitmap_Destroy(bitmap);
      error = pixels > BARE_PDFIUM_MAX_PIXELS ? BARE_PDFIUM_E_IMAGE_LIMIT : BARE_PDFIUM_E_IMAGES_LIMIT;
      break;
    }

    if (FPDFBitmap_GetWidth(bitmap) < BARE_PDFIUM_MIN_IMAGE_PX || FPDFBitmap_GetHeight(bitmap) < BARE_PDFIUM_MIN_IMAGE_PX) {
      FPDFBitmap_Destroy(bitmap);
      continue;
    }

    int width = FPDFBitmap_GetWidth(bitmap);
    if (FPDFBitmap_GetFormat(bitmap) != FPDFBitmap_BGRA || FPDFBitmap_GetStride(bitmap) != width * 4) {
      FPDFBitmap_Destroy(bitmap);
      continue;
    }

    images[count].width = width;
    images[count].height = FPDFBitmap_GetHeight(bitmap);
    images[count].rgba = (uint8_t *) FPDFBitmap_GetBuffer(bitmap);
    images[count].bitmap = bitmap;
    boxes[count] = found.boxes[i];
    count++;
  }

  free(found.objects);
  free(found.boxes);
  bare_pdfium__drop_page(handle);

  bare_pdfium__unlock();

  if (error) {
    for (uint32_t i = 0; i < count; i++)
      FPDFBitmap_Destroy(images[i].bitmap);
    free(images);
    free(boxes);
    bare_pdfium__throw(env, error);
    return NULL;
  }

  js_value_t *result;
  err = js_create_array(env, &result);
  assert(err == 0);

  for (uint32_t i = 0; i < count; i++) {
    js_value_t *item = bare_pdfium__raster_result(env, &images[i]);
    js_value_t *bounds = bare_pdfium__box_value(env, &boxes[i]);
    err = js_set_named_property(env, item, "bounds", bounds);
    assert(err == 0);

    err = js_set_element(env, result, i, item);
    assert(err == 0);
  }

  free(images);
  free(boxes);

  return result;
}

static js_value_t *
bare_pdfium_extract_text(js_env_t *env, js_callback_info_t *info) {
  int err;

  size_t argc = 3;
  js_value_t *argv[3];

  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  bare_pdfium_doc_t *handle = bare_pdfium__handle(env, argv[0]);
  if (!bare_pdfium__usable(env, handle)) return NULL;

  int64_t page_index;
  err = js_get_value_int64(env, argv[1], &page_index);
  assert(err == 0);

  bool clip;
  err = js_get_value_bool(env, argv[2], &clip);
  assert(err == 0);

  unsigned short *text;
  size_t units;
  bare_pdfium__lock();
  const char *error = bare_pdfium__page_text(handle, (int) page_index, clip, &text, &units);
  bare_pdfium__unlock();

  if (error) {
    bare_pdfium__throw(env, error);
    return NULL;
  }

  js_value_t *result = bare_pdfium__text_result(env, text, units);
  free(text);

  return result;
}

static js_value_t *
bare_pdfium__queue_job(js_env_t *env, js_value_t *external, int64_t page_index, bare_pdfium_job_t **result) {
  int err;

  bare_pdfium_job_t *job = calloc(1, sizeof(bare_pdfium_job_t));
  job->req.data = job;
  job->env = env;
  job->handle = bare_pdfium__handle(env, external);
  job->page_index = (int) page_index;

  err = js_create_reference(env, external, 1, &job->ref);
  assert(err == 0);
  job->handle->pending++;

  js_value_t *promise;
  err = js_create_promise(env, &job->deferred, &promise);
  assert(err == 0);

  *result = job;
  return promise;
}

static void
bare_pdfium__settle_job(bare_pdfium_job_t *job, js_value_t *resolution) {
  int err;
  js_env_t *env = job->env;

  bare_pdfium_doc_t *handle = job->handle;

  if (!handle->exiting) {
    err = job->error
            ? js_reject_deferred(env, job->deferred, bare_pdfium__error_value(env, job->error))
            : js_resolve_deferred(env, job->deferred, resolution);
    assert(err == 0);
  }

  err = js_delete_reference(env, job->ref);
  assert(err == 0);

  if (job->abort_ref) {
    err = js_delete_reference(env, job->abort_ref);
    assert(err == 0);
  }

  handle->pending--;
  bare_pdfium__settle_teardown(handle);

  free(job->text);
  free(job->boxes);
  free(job->raster.rgba);
  free(job);
}

static void
bare_pdfium__text_work(uv_work_t *req) {
  bare_pdfium_job_t *job = (bare_pdfium_job_t *) req->data;
  bare_pdfium__lock();
  job->error = job->handle->doc
                 ? bare_pdfium__page_text(job->handle, job->page_index, job->clip, &job->text, &job->units)
                 : BARE_PDFIUM_E_CLOSED;
  bare_pdfium__unlock();
}

static void
bare_pdfium__text_done(uv_work_t *req, int status) {
  int err;
  bare_pdfium_job_t *job = (bare_pdfium_job_t *) req->data;
  js_env_t *env = job->env;

  js_handle_scope_t *scope;
  err = js_open_handle_scope(env, &scope);
  assert(err == 0);

  js_value_t *result = job->error || job->handle->exiting ? NULL : bare_pdfium__text_result(env, job->text, job->units);
  bare_pdfium__settle_job(job, result);

  err = js_close_handle_scope(env, scope);
  assert(err == 0);
}

static js_value_t *
bare_pdfium_extract_text_async(js_env_t *env, js_callback_info_t *info) {
  int err;

  size_t argc = 3;
  js_value_t *argv[3];

  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  int64_t page_index;
  err = js_get_value_int64(env, argv[1], &page_index);
  assert(err == 0);

  if (bare_pdfium__handle(env, argv[0]) == NULL) {
    bare_pdfium__throw(env, BARE_PDFIUM_E_CLOSED);
    return NULL;
  }

  bare_pdfium_job_t *job;
  js_value_t *promise = bare_pdfium__queue_job(env, argv[0], page_index, &job);

  err = js_get_value_bool(env, argv[2], &job->clip);
  assert(err == 0);

  err = bare_pdfium__queue_work(env, &job->req, bare_pdfium__text_work, bare_pdfium__text_done);
  assert(err == 0);

  return promise;
}

static void
bare_pdfium__render_work(uv_work_t *req) {
  bare_pdfium_job_t *job = (bare_pdfium_job_t *) req->data;
  bare_pdfium__lock();
  job->error = job->handle->doc
                 ? bare_pdfium__render_page(job->handle, job->page_index, job->scale, &job->region, job->abort, &job->raster)
                 : BARE_PDFIUM_E_CLOSED;
  bare_pdfium__unlock();
}

static void
bare_pdfium__render_done(uv_work_t *req, int status) {
  int err;
  bare_pdfium_job_t *job = (bare_pdfium_job_t *) req->data;
  js_env_t *env = job->env;

  js_handle_scope_t *scope;
  err = js_open_handle_scope(env, &scope);
  assert(err == 0);

  js_value_t *result = job->error || job->handle->exiting ? NULL : bare_pdfium__raster_result(env, &job->raster);
  bare_pdfium__settle_job(job, result);

  err = js_close_handle_scope(env, scope);
  assert(err == 0);
}

static js_value_t *
bare_pdfium_render_async(js_env_t *env, js_callback_info_t *info) {
  int err;

  size_t argc = 5;
  js_value_t *argv[5];

  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  int64_t page_index;
  err = js_get_value_int64(env, argv[1], &page_index);
  assert(err == 0);

  if (bare_pdfium__handle(env, argv[0]) == NULL) {
    bare_pdfium__throw(env, BARE_PDFIUM_E_CLOSED);
    return NULL;
  }

  bare_pdfium_job_t *job;
  js_value_t *promise = bare_pdfium__queue_job(env, argv[0], page_index, &job);

  err = js_get_value_double(env, argv[2], &job->scale);
  assert(err == 0);

  job->region = bare_pdfium__region(env, argv[3]);

  bool has_abort = false;
  err = js_is_typedarray(env, argv[4], &has_abort);
  assert(err == 0);
  if (has_abort) {
    void *data;
    err = js_get_typedarray_info(env, argv[4], NULL, &data, NULL, NULL, NULL);
    assert(err == 0);
    job->abort = (uint8_t *) data;
    err = js_create_reference(env, argv[4], 1, &job->abort_ref);
    assert(err == 0);
  }

  err = bare_pdfium__queue_work(env, &job->req, bare_pdfium__render_work, bare_pdfium__render_done);
  assert(err == 0);

  return promise;
}

static int *
bare_pdfium__copy_pages(js_env_t *env, js_value_t *value, size_t *len) {
  int err;
  void *data;
  err = js_get_typedarray_info(env, value, NULL, &data, len, NULL, NULL);
  assert(err == 0);
  int *pages = malloc((*len ? *len : 1) * sizeof(int));
  memcpy(pages, data, *len * sizeof(int));
  return pages;
}

static utf16_t *
bare_pdfium__utf16(js_env_t *env, js_value_t *value) {
  int err;
  size_t len;
  err = js_get_value_string_utf16le(env, value, NULL, 0, &len);
  assert(err == 0);
  utf16_t *str = malloc((len + 1) * sizeof(utf16_t));
  err = js_get_value_string_utf16le(env, value, str, len + 1, &len);
  assert(err == 0);
  str[len] = 0;
  return str;
}

static char *
bare_pdfium__utf8(js_env_t *env, js_value_t *value) {
  int err;
  size_t len;
  err = js_get_value_string_utf8(env, value, NULL, 0, &len);
  assert(err == 0);
  char *str = malloc(len + 1);
  err = js_get_value_string_utf8(env, value, (utf8_t *) str, len + 1, &len);
  assert(err == 0);
  str[len] = 0;
  return str;
}

static bool
bare_pdfium__utf16_equal(const utf16_t *a, const utf16_t *b) {
  while (*a && *a == *b)
    a++, b++;
  return *a == *b;
}

static js_value_t *
bare_pdfium_create(js_env_t *env, js_callback_info_t *info) {
  int err;

  bare_pdfium__lock();
  bare_pdfium__ensure_init();
  FPDF_DOCUMENT doc = FPDF_CreateNewDocument();
  if (doc) bare_pdfium_documents++;
  bare_pdfium__unlock();

  if (doc == NULL) {
    bare_pdfium__throw(env, BARE_PDFIUM_E_CREATE);
    return NULL;
  }

  bare_pdfium_doc_t *handle = calloc(1, sizeof(bare_pdfium_doc_t));
  handle->doc = doc;

  return bare_pdfium__wrap_doc(env, handle);
}

typedef struct {
  unsigned long *slots;
  size_t capacity;
} bare_pdfium_seen_t;

static bool
bare_pdfium__seen_init(bare_pdfium_seen_t *seen, size_t count) {
  seen->capacity = 16;
  while (seen->capacity < count * 2)
    seen->capacity *= 2;
  seen->slots = calloc(seen->capacity, sizeof(unsigned long));
  return seen->slots != NULL;
}

static bool
bare_pdfium__seen_add(bare_pdfium_seen_t *seen, unsigned long number) {
  if (number == 0) return true;
  size_t i = (number * 2654435761u) & (seen->capacity - 1);
  while (seen->slots[i] != 0) {
    if (seen->slots[i] == number) return false;
    i = (i + 1) & (seen->capacity - 1);
  }
  seen->slots[i] = number;
  return true;
}

static const char *
bare_pdfium__rotate_pages(FPDF_DOCUMENT doc, const int *pages, size_t len, int turns) {
  bare_pdfium_seen_t seen;
  if (!bare_pdfium__seen_init(&seen, len)) return BARE_PDFIUM_E_MEMORY;
  const char *error = NULL;
  for (size_t i = 0; i < len && error == NULL; i++) {
    FPDF_PAGE page = FPDF_LoadPageWithoutContent(doc, pages[i]);
    if (page == NULL) {
      error = BARE_PDFIUM_E_PAGE;
      break;
    }
    if (bare_pdfium__seen_add(&seen, FPDFPage_GetObjectNumber(page))) {
      FPDFPage_SetRotation(page, ((FPDFPage_GetRotation(page) + turns) % 4 + 4) % 4);
    }
    FPDF_ClosePage(page);
  }
  free(seen.slots);
  return error;
}

static const size_t BARE_PDFIUM_MAX_SAVE_HINT = 268435456;

typedef struct {
  FPDF_FILEWRITE base;
  uint8_t *data;
  size_t len;
  size_t cap;
  size_t hint;
} bare_pdfium_writer_t;

static int
bare_pdfium__write_block(FPDF_FILEWRITE *self, const void *data, unsigned long size) {
  bare_pdfium_writer_t *writer = (bare_pdfium_writer_t *) self;
  if (writer->len + size > writer->cap) {
    size_t cap = writer->cap ? writer->cap : 65536 + writer->hint;
    while (cap < writer->len + size)
      cap *= 2;
    uint8_t *grown = realloc(writer->data, cap);
    if (grown == NULL) return 0;
    writer->data = grown;
    writer->cap = cap;
  }
  memcpy(writer->data + writer->len, data, size);
  writer->len += size;
  return 1;
}

static const char *
bare_pdfium__save_document(bare_pdfium_doc_t *handle, bool remove_security, uint8_t **data, size_t *len) {
  bare_pdfium_writer_t writer = {0};
  writer.hint = handle->source_len < BARE_PDFIUM_MAX_SAVE_HINT ? handle->source_len : BARE_PDFIUM_MAX_SAVE_HINT;
  writer.base.version = 1;
  writer.base.WriteBlock = bare_pdfium__write_block;

  // PDFium subsets every new font a page's own text uses, and imported pages are new objects too,
  // whose form XObjects and appearances may use glyphs it cannot see
  FPDF_DWORD flags = remove_security ? FPDF_REMOVE_SECURITY : FPDF_NO_INCREMENTAL;
  if (handle->own_fonts && !handle->imported && !handle->whole_fonts) flags |= FPDF_SUBSET_NEW_FONTS;

  if (!FPDF_SaveAsCopy(handle->doc, &writer.base, flags)) {
    free(writer.data);
    return BARE_PDFIUM_E_SAVE;
  }

  uint8_t *exact = writer.len ? realloc(writer.data, writer.len) : NULL;
  *data = exact ? exact : writer.data;
  *len = writer.len;
  return NULL;
}

static const char *
bare_pdfium__stamp(FPDF_DOCUMENT doc, FPDF_PAGE page, FPDF_FONT font, const utf16_t *text, double size, double angle, uint32_t color, bool under) {
  double base = size > 0 ? size : 100;
  FPDF_PAGEOBJECT object = font
                             ? FPDFPageObj_CreateTextObj(doc, font, (float) base)
                             : FPDFPageObj_NewTextObj(doc, "Helvetica-Bold", (float) base);
  if (object == NULL) return BARE_PDFIUM_E_STAMP_CREATE;

  if (!FPDFText_SetText(object, (FPDF_WIDESTRING) text)) {
    FPDFPageObj_Destroy(object);
    return BARE_PDFIUM_E_STAMP_SET;
  }

  FPDFPageObj_SetFillColor(object, (color >> 24) & 0xff, (color >> 16) & 0xff, (color >> 8) & 0xff, color & 0xff);

  float left, bottom, right, top;
  if (!FPDFPageObj_GetBounds(object, &left, &bottom, &right, &top)) {
    FPDFPageObj_Destroy(object);
    return BARE_PDFIUM_E_STAMP_MEASURE;
  }

  FS_RECTF box;
  if (!FPDF_GetPageBoundingBox(page, &box)) {
    FPDFPageObj_Destroy(object);
    return BARE_PDFIUM_E_STAMP_BOX;
  }

  double radians = (angle + 90.0 * FPDFPage_GetRotation(page)) * 3.14159265358979323846 / 180.0;
  double cos_a = cos(radians), sin_a = sin(radians);

  double text_width = (double) right - left, text_height = (double) top - bottom;
  double page_width = (double) box.right - box.left, page_height = (double) box.top - box.bottom;

  double scale = 1;
  if (size <= 0 && text_width > 0) {
    double span_x = fabs(text_width * cos_a) + fabs(text_height * sin_a);
    double span_y = fabs(text_width * sin_a) + fabs(text_height * cos_a);
    scale = fmin(0.8 * page_width / span_x, 0.8 * page_height / span_y);
  }

  double mid_x = ((double) left + right) / 2, mid_y = ((double) bottom + top) / 2;
  double center_x = ((double) box.left + box.right) / 2, center_y = ((double) box.bottom + box.top) / 2;

  double a = scale * cos_a, b = scale * sin_a, c = -scale * sin_a, d = scale * cos_a;
  FPDFPageObj_Transform(object, a, b, c, d, center_x - (a * mid_x + c * mid_y), center_y - (b * mid_x + d * mid_y));

  bool inserted = under ? FPDFPage_InsertObjectAtIndex(page, object, 0) : (FPDFPage_InsertObject(page, object), true);
  if (!inserted) {
    FPDFPageObj_Destroy(object);
    return BARE_PDFIUM_E_STAMP_INSERT;
  }

  return FPDFPage_GenerateContent(page) ? NULL : BARE_PDFIUM_E_CONTENT;
}

static const char *
bare_pdfium__watermark_pages(FPDF_DOCUMENT doc, const int *pages, size_t len, const utf16_t *text, const uint8_t *font_data, size_t font_len, double size, double angle, uint32_t color, bool under) {
  FPDF_FONT font = NULL;
  if (font_data) {
    font = FPDFText_LoadFont(doc, font_data, (uint32_t) font_len, FPDF_FONT_TRUETYPE, true);
    if (font == NULL) return BARE_PDFIUM_E_FONT_LOAD;
  }

  bare_pdfium_seen_t seen;
  if (!bare_pdfium__seen_init(&seen, len)) {
    if (font) FPDFFont_Close(font);
    return BARE_PDFIUM_E_MEMORY;
  }

  const char *error = NULL;
  for (size_t i = 0; i < len && error == NULL; i++) {
    FPDF_PAGE page = FPDF_LoadPage(doc, pages[i]);
    if (page == NULL) {
      error = BARE_PDFIUM_E_PAGE;
      break;
    }
    if (bare_pdfium__seen_add(&seen, FPDFPage_GetObjectNumber(page))) {
      error = bare_pdfium__stamp(doc, page, font, text, size, angle, color, under);
    }
    FPDF_ClosePage(page);
  }

  free(seen.slots);
  if (font) FPDFFont_Close(font);

  return error;
}

enum {
  BARE_PDFIUM_WIDGET_PAGE,
  BARE_PDFIUM_WIDGET_TYPE,
  BARE_PDFIUM_WIDGET_FLAGS,
  BARE_PDFIUM_WIDGET_OPTIONS,
  BARE_PDFIUM_WIDGET_NAME,
  BARE_PDFIUM_WIDGET_VALUE,
  BARE_PDFIUM_WIDGET_EXPORT_VALUE,
  BARE_PDFIUM_WIDGET_FIELDS
};

enum {
  BARE_PDFIUM_WIDGET_READ_ONLY = 1,
  BARE_PDFIUM_WIDGET_REQUIRED = 2,
  BARE_PDFIUM_WIDGET_EDITABLE = 4,
  BARE_PDFIUM_WIDGET_MULTI_SELECT = 8,
  BARE_PDFIUM_WIDGET_CHECKED = 16
};

typedef struct {
  int32_t *fields;
  bare_pdfium_box_t *rects;
  size_t count;
  size_t capacity;
  int32_t *option_units;
  uint8_t *option_selected;
  size_t option_count;
  size_t option_capacity;
  bare_pdfium_text_t text;
  bool failed;
} bare_pdfium_widgets_t;

typedef enum {
  BARE_PDFIUM_ENTRY_CHECK,
  BARE_PDFIUM_ENTRY_TEXT,
  BARE_PDFIUM_ENTRY_ITEMS
} bare_pdfium_entry_kind_t;

typedef struct {
  utf16_t *name;
  bare_pdfium_entry_kind_t kind;
  bool checked;
  utf16_t *text;
  utf16_t **items;
  uint32_t item_count;
  bool done;
} bare_pdfium_entry_t;

typedef struct {
  FPDF_FORMHANDLE form;
  FPDF_PAGE page;
  FPDF_ANNOTATION annot;
  int page_index;
  bare_pdfium_widgets_t *widgets;
  bare_pdfium_entry_t *entries;
  size_t entry_count;
} bare_pdfium_form_walk_t;

typedef void (*bare_pdfium_widget_fn)(bare_pdfium_form_walk_t *walk);

typedef unsigned long (*bare_pdfium_annot_text_fn)(FPDF_FORMHANDLE, FPDF_ANNOTATION, FPDF_WCHAR *, unsigned long);

static utf16_t *
bare_pdfium__annot_text(FPDF_FORMHANDLE form, FPDF_ANNOTATION annot, bare_pdfium_annot_text_fn fn) {
  unsigned long bytes = fn(form, annot, NULL, 0);
  utf16_t *str = calloc(bytes / 2 + 1, sizeof(utf16_t));
  if (bytes) fn(form, annot, (FPDF_WCHAR *) str, bytes);
  return str;
}

static utf16_t *
bare_pdfium__option_label(FPDF_FORMHANDLE form, FPDF_ANNOTATION annot, int index) {
  unsigned long bytes = FPDFAnnot_GetOptionLabel(form, annot, index, NULL, 0);
  utf16_t *str = calloc(bytes / 2 + 1, sizeof(utf16_t));
  if (bytes) FPDFAnnot_GetOptionLabel(form, annot, index, (FPDF_WCHAR *) str, bytes);
  return str;
}

static const char *
bare_pdfium__walk_widgets(FPDF_DOCUMENT doc, bare_pdfium_form_walk_t *walk, bare_pdfium_widget_fn fn) {
  FPDF_FORMFILLINFO info;
  memset(&info, 0, sizeof(info));
  info.version = 1;

  walk->form = FPDFDOC_InitFormFillEnvironment(doc, &info);
  if (walk->form == NULL) return BARE_PDFIUM_E_FORM;

  const char *error = NULL;
  int count = FPDF_GetPageCount(doc);

  for (int i = 0; i < count && error == NULL; i++) {
    FPDF_PAGE page = FPDF_LoadPageWithoutContent(doc, i);
    if (page == NULL) {
      error = BARE_PDFIUM_E_PAGE;
      break;
    }
    FORM_OnAfterLoadPage(page, walk->form);

    walk->page = page;
    walk->page_index = i;

    int annots = FPDFPage_GetAnnotCount(page);
    for (int j = 0; j < annots; j++) {
      FPDF_ANNOTATION annot = FPDFPage_GetAnnot(page, j);
      if (annot == NULL) continue;
      if (FPDFAnnot_GetSubtype(annot) == FPDF_ANNOT_WIDGET) {
        walk->annot = annot;
        fn(walk);
      }
      FPDFPage_CloseAnnot(annot);
    }

    FORM_OnBeforeClosePage(page, walk->form);
    FPDF_ClosePage(page);
  }

  FPDFDOC_ExitFormFillEnvironment(walk->form);

  return error;
}

typedef struct {
  FPDF_FORMHANDLE form;
  FPDF_ANNOTATION annot;
  bare_pdfium_annot_text_fn fn;
  int option;
} bare_pdfium_annot_string_t;

static unsigned long
bare_pdfium__annot_string(void *context, void *buffer, unsigned long bytes) {
  bare_pdfium_annot_string_t *source = (bare_pdfium_annot_string_t *) context;
  if (source->fn) return source->fn(source->form, source->annot, (FPDF_WCHAR *) buffer, bytes);
  return FPDFAnnot_GetOptionLabel(source->form, source->annot, source->option, (FPDF_WCHAR *) buffer, bytes);
}

static int32_t
bare_pdfium__collect_string(bare_pdfium_widgets_t *widgets, bare_pdfium_annot_string_t *source) {
  bare_pdfium_string_buffer_t buffer;
  bare_pdfium_string_t string = bare_pdfium__read_string(&buffer, bare_pdfium__annot_string, source);
  size_t units = 0;
  while (units < string.units && string.text[units] != 0)
    units++;
  size_t before = widgets->text.count;
  bare_pdfium__text_append(&widgets->text, string.text, units);
  free(buffer.heap);
  return (int32_t) (widgets->text.count - before);
}

static int
bare_pdfium__widget_type(int type) {
  switch (type) {
  case FPDF_FORMFIELD_PUSHBUTTON:
    return 1;
  case FPDF_FORMFIELD_CHECKBOX:
    return 2;
  case FPDF_FORMFIELD_RADIOBUTTON:
    return 3;
  case FPDF_FORMFIELD_COMBOBOX:
    return 4;
  case FPDF_FORMFIELD_LISTBOX:
    return 5;
  case FPDF_FORMFIELD_TEXTFIELD:
    return 6;
  case FPDF_FORMFIELD_SIGNATURE:
    return 7;
  default:
    return 0;
  }
}

static void
bare_pdfium__collect_widget(bare_pdfium_form_walk_t *walk) {
  bare_pdfium_widgets_t *widgets = walk->widgets;
  if (widgets->failed) return;

  if (widgets->count == widgets->capacity) {
    size_t capacity = widgets->capacity ? widgets->capacity * 2 : 16;
    int32_t *fields = realloc(widgets->fields, capacity * BARE_PDFIUM_WIDGET_FIELDS * sizeof(int32_t));
    if (fields) widgets->fields = fields;
    bare_pdfium_box_t *rects = fields ? realloc(widgets->rects, capacity * sizeof(bare_pdfium_box_t)) : NULL;
    if (rects) widgets->rects = rects;
    if (fields == NULL || rects == NULL) {
      widgets->failed = true;
      return;
    }
    widgets->capacity = capacity;
  }

  FPDF_FORMHANDLE form = walk->form;
  FPDF_ANNOTATION annot = walk->annot;
  int32_t *fields = widgets->fields + widgets->count * BARE_PDFIUM_WIDGET_FIELDS;
  bare_pdfium_box_t *box = &widgets->rects[widgets->count++];

  int type = FPDFAnnot_GetFormFieldType(form, annot);
  int flags = FPDFAnnot_GetFormFieldFlags(form, annot);

  fields[BARE_PDFIUM_WIDGET_PAGE] = walk->page_index;
  fields[BARE_PDFIUM_WIDGET_TYPE] = bare_pdfium__widget_type(type);
  fields[BARE_PDFIUM_WIDGET_FLAGS] =
    ((flags & FPDF_FORMFLAG_READONLY) ? BARE_PDFIUM_WIDGET_READ_ONLY : 0) |
    ((flags & FPDF_FORMFLAG_REQUIRED) ? BARE_PDFIUM_WIDGET_REQUIRED : 0) |
    ((flags & FPDF_FORMFLAG_CHOICE_EDIT) ? BARE_PDFIUM_WIDGET_EDITABLE : 0) |
    ((flags & FPDF_FORMFLAG_CHOICE_MULTI_SELECT) ? BARE_PDFIUM_WIDGET_MULTI_SELECT : 0) |
    (FPDFAnnot_IsChecked(form, annot) ? BARE_PDFIUM_WIDGET_CHECKED : 0);
  fields[BARE_PDFIUM_WIDGET_OPTIONS] = 0;

  bare_pdfium_annot_string_t source = {form, annot, FPDFAnnot_GetFormFieldName, 0};
  fields[BARE_PDFIUM_WIDGET_NAME] = bare_pdfium__collect_string(widgets, &source);
  source.fn = FPDFAnnot_GetFormFieldValue;
  fields[BARE_PDFIUM_WIDGET_VALUE] = bare_pdfium__collect_string(widgets, &source);
  source.fn = FPDFAnnot_GetFormFieldExportValue;
  fields[BARE_PDFIUM_WIDGET_EXPORT_VALUE] = bare_pdfium__collect_string(widgets, &source);

  FS_RECTF rect;
  if (FPDFAnnot_GetRect(annot, &rect)) {
    box->left = fmin(rect.left, rect.right);
    box->right = fmax(rect.left, rect.right);
    box->bottom = fmin(rect.bottom, rect.top);
    box->top = fmax(rect.bottom, rect.top);
  } else {
    box->left = box->right = box->bottom = box->top = 0;
  }

  if (type == FPDF_FORMFIELD_COMBOBOX || type == FPDF_FORMFIELD_LISTBOX) {
    int count = FPDFAnnot_GetOptionCount(form, annot);
    if (count > 0) {
      size_t needed = widgets->option_count + (size_t) count;
      if (needed > widgets->option_capacity) {
        size_t capacity = widgets->option_capacity ? widgets->option_capacity : 16;
        while (capacity < needed)
          capacity *= 2;
        int32_t *units = realloc(widgets->option_units, capacity * sizeof(int32_t));
        if (units) widgets->option_units = units;
        uint8_t *selected = units ? realloc(widgets->option_selected, capacity) : NULL;
        if (selected) widgets->option_selected = selected;
        if (units == NULL || selected == NULL) {
          widgets->failed = true;
          return;
        }
        widgets->option_capacity = capacity;
      }
      fields[BARE_PDFIUM_WIDGET_OPTIONS] = count;
      source.fn = NULL;
      for (int i = 0; i < count; i++) {
        source.option = i;
        widgets->option_units[widgets->option_count] = bare_pdfium__collect_string(widgets, &source);
        widgets->option_selected[widgets->option_count] = FPDFAnnot_IsOptionSelected(form, annot, i) ? 1 : 0;
        widgets->option_count++;
      }
    }
  }
}

static void
bare_pdfium__free_widgets(bare_pdfium_widgets_t *widgets) {
  free(widgets->fields);
  free(widgets->rects);
  free(widgets->option_units);
  free(widgets->option_selected);
  free(widgets->text.units);
  memset(widgets, 0, sizeof(*widgets));
}

static const char *
bare_pdfium__form_widgets(FPDF_DOCUMENT doc, bare_pdfium_widgets_t *widgets) {
  bare_pdfium_form_walk_t walk = {.widgets = widgets};
  const char *error = FPDF_GetFormType(doc) == FORMTYPE_NONE
                        ? NULL
                        : bare_pdfium__walk_widgets(doc, &walk, bare_pdfium__collect_widget);
  if (error == NULL && (widgets->failed || widgets->text.failed)) error = BARE_PDFIUM_E_MEMORY;
  if (error) bare_pdfium__free_widgets(widgets);
  return error;
}

static js_value_t *
bare_pdfium__widgets_result(js_env_t *env, const bare_pdfium_widgets_t *widgets) {
  int err;

  js_value_t *result;
  err = js_create_array_with_length(env, 5, &result);
  assert(err == 0);

  void *data;
  js_value_t *value = bare_pdfium__typedarray(env, js_int32array, sizeof(int32_t), widgets->count * BARE_PDFIUM_WIDGET_FIELDS, &data);
  if (widgets->count) memcpy(data, widgets->fields, widgets->count * BARE_PDFIUM_WIDGET_FIELDS * sizeof(int32_t));
  err = js_set_element(env, result, 0, value);
  assert(err == 0);

  err = js_set_element(env, result, 1, bare_pdfium__boxes_value(env, widgets->rects, widgets->count));
  assert(err == 0);

  value = bare_pdfium__typedarray(env, js_int32array, sizeof(int32_t), widgets->option_count, &data);
  if (widgets->option_count) memcpy(data, widgets->option_units, widgets->option_count * sizeof(int32_t));
  err = js_set_element(env, result, 2, value);
  assert(err == 0);

  value = bare_pdfium__typedarray(env, js_uint8array, 1, widgets->option_count, &data);
  if (widgets->option_count) memcpy(data, widgets->option_selected, widgets->option_count);
  err = js_set_element(env, result, 3, value);
  assert(err == 0);

  err = js_set_element(env, result, 4, bare_pdfium__text_value(env, &widgets->text));
  assert(err == 0);

  return result;
}

static void
bare_pdfium__toggle(bare_pdfium_form_walk_t *walk) {
  bool before = FPDFAnnot_IsChecked(walk->form, walk->annot);

  if (FORM_SetFocusedAnnot(walk->form, walk->annot)) {
    FORM_OnChar(walk->form, walk->page, ' ', 0);
    FORM_ForceToKillFocus(walk->form);
  }

  if (FPDFAnnot_IsChecked(walk->form, walk->annot) != before) return;

  FS_RECTF rect;
  if (!FPDFAnnot_GetRect(walk->annot, &rect)) return;
  double x = ((double) rect.left + rect.right) / 2, y = ((double) rect.bottom + rect.top) / 2;
  FORM_OnLButtonDown(walk->form, walk->page, 0, x, y);
  FORM_OnLButtonUp(walk->form, walk->page, 0, x, y);
  FORM_ForceToKillFocus(walk->form);
}

static void
bare_pdfium__fill_text(bare_pdfium_form_walk_t *walk, const utf16_t *text) {
  if (!FORM_SetFocusedAnnot(walk->form, walk->annot)) return;
  FORM_SelectAllText(walk->form, walk->page);
  FORM_ReplaceSelection(walk->form, walk->page, (FPDF_WIDESTRING) text);
  FORM_ForceToKillFocus(walk->form);
}

static void
bare_pdfium__fill_choice(bare_pdfium_form_walk_t *walk, const bare_pdfium_entry_t *entry, bool combo) {
  if (!FORM_SetFocusedAnnot(walk->form, walk->annot)) return;

  int count = FPDFAnnot_GetOptionCount(walk->form, walk->annot);
  for (int i = 0; i < count; i++) {
    utf16_t *label = bare_pdfium__option_label(walk->form, walk->annot, i);
    bool select = false;
    for (uint32_t k = 0; k < entry->item_count && !select; k++) {
      select = bare_pdfium__utf16_equal(label, entry->items[k]);
    }
    free(label);
    if (select || !combo) FORM_SetIndexSelected(walk->form, walk->page, i, select);
  }

  FORM_ForceToKillFocus(walk->form);
}

static void
bare_pdfium__fill_widget(bare_pdfium_form_walk_t *walk) {
  utf16_t *name = bare_pdfium__annot_text(walk->form, walk->annot, FPDFAnnot_GetFormFieldName);
  bare_pdfium_entry_t *entry = NULL;
  for (size_t i = 0; i < walk->entry_count && entry == NULL; i++) {
    if (bare_pdfium__utf16_equal(name, walk->entries[i].name)) entry = &walk->entries[i];
  }
  free(name);

  if (entry == NULL || entry->done) return;

  int type = FPDFAnnot_GetFormFieldType(walk->form, walk->annot);

  if (type == FPDF_FORMFIELD_CHECKBOX || type == FPDF_FORMFIELD_RADIOBUTTON) {
    bool want = false;
    if (entry->kind == BARE_PDFIUM_ENTRY_CHECK) {
      want = entry->checked;
    } else if (entry->kind == BARE_PDFIUM_ENTRY_TEXT) {
      utf16_t *export_value = bare_pdfium__annot_text(walk->form, walk->annot, FPDFAnnot_GetFormFieldExportValue);
      want = bare_pdfium__utf16_equal(entry->text, export_value);
      free(export_value);
    }
    bool checked = FPDFAnnot_IsChecked(walk->form, walk->annot);
    if (want != checked && (want || type == FPDF_FORMFIELD_CHECKBOX)) bare_pdfium__toggle(walk);
    return;
  }

  if (entry->kind == BARE_PDFIUM_ENTRY_TEXT) {
    bare_pdfium__fill_text(walk, entry->text);
  } else if (entry->kind == BARE_PDFIUM_ENTRY_ITEMS) {
    bare_pdfium__fill_choice(walk, entry, type == FPDF_FORMFIELD_COMBOBOX);
  }

  entry->done = true;
}

static bare_pdfium_entry_t *
bare_pdfium__entries(js_env_t *env, js_value_t *names, js_value_t *values, size_t *count) {
  int err;

  uint32_t len;
  err = js_get_array_length(env, names, &len);
  assert(err == 0);

  bare_pdfium_entry_t *entries = calloc(len ? len : 1, sizeof(bare_pdfium_entry_t));

  for (uint32_t i = 0; i < len; i++) {
    bare_pdfium_entry_t *entry = &entries[i];

    js_value_t *name, *value;
    err = js_get_element(env, names, i, &name);
    assert(err == 0);
    err = js_get_element(env, values, i, &value);
    assert(err == 0);

    entry->name = bare_pdfium__utf16(env, name);

    js_value_type_t type;
    err = js_typeof(env, value, &type);
    assert(err == 0);

    if (type == js_boolean) {
      entry->kind = BARE_PDFIUM_ENTRY_CHECK;
      err = js_get_value_bool(env, value, &entry->checked);
      assert(err == 0);
    } else if (type == js_string) {
      entry->kind = BARE_PDFIUM_ENTRY_TEXT;
      entry->text = bare_pdfium__utf16(env, value);
    } else {
      entry->kind = BARE_PDFIUM_ENTRY_ITEMS;
      err = js_get_array_length(env, value, &entry->item_count);
      assert(err == 0);
      entry->items = malloc((entry->item_count ? entry->item_count : 1) * sizeof(utf16_t *));
      for (uint32_t k = 0; k < entry->item_count; k++) {
        js_value_t *item;
        err = js_get_element(env, value, k, &item);
        assert(err == 0);
        entry->items[k] = bare_pdfium__utf16(env, item);
      }
    }
  }

  *count = len;
  return entries;
}

static void
bare_pdfium__free_entries(bare_pdfium_entry_t *entries, size_t count) {
  if (entries == NULL) return;
  for (size_t i = 0; i < count; i++) {
    free(entries[i].name);
    free(entries[i].text);
    for (uint32_t k = 0; k < entries[i].item_count; k++)
      free(entries[i].items[k]);
    free(entries[i].items);
  }
  free(entries);
}

typedef enum {
  BARE_PDFIUM_DRAW_TEXT,
  BARE_PDFIUM_DRAW_RECT,
  BARE_PDFIUM_DRAW_LINE,
  BARE_PDFIUM_DRAW_IMAGE,
  BARE_PDFIUM_DRAW_LINK
} bare_pdfium_draw_kind_t;

typedef struct {
  bare_pdfium_draw_kind_t kind;
  int32_t font;
  double size;
  double x;
  double y;
  double x2;
  double y2;
  double width;
  double height;
  double line_width;
  uint32_t fill;
  uint32_t stroke;
  utf16_t *text;
  char *uri;
  int32_t image;
} bare_pdfium_draw_item_t;

typedef enum {
  BARE_PDFIUM_RESULT_NONE,
  BARE_PDFIUM_RESULT_BUFFER,
  BARE_PDFIUM_RESULT_WIDGETS
} bare_pdfium_result_kind_t;

typedef struct bare_pdfium_edit_job_s bare_pdfium_edit_job_t;

struct bare_pdfium_edit_job_s {
  uv_work_t req;
  js_env_t *env;
  js_deferred_t *deferred;
  js_ref_t *ref;
  js_ref_t *source_ref;
  js_value_t *source_value;
  bare_pdfium_doc_t *handle;
  bare_pdfium_doc_t *source;
  const char *(*work)(bare_pdfium_edit_job_t *job);
  bare_pdfium_result_kind_t result;
  int *pages;
  size_t pages_len;
  int32_t number;
  bool flag;
  utf16_t *text;
  uint8_t *font;
  size_t font_len;
  double size;
  double angle;
  uint32_t color;
  bare_pdfium_entry_t *entries;
  size_t entry_count;
  const char *error;
  uint8_t *data;
  size_t len;
  bare_pdfium_widgets_t widgets;
  bare_pdfium_draw_item_t *items;
  size_t item_count;
};

typedef void (*bare_pdfium_edit_setup_fn)(js_env_t *env, js_value_t **argv, bare_pdfium_edit_job_t *job);

static const char *
bare_pdfium__import_work(bare_pdfium_edit_job_t *job) {
  int at = job->number < 0 ? FPDF_GetPageCount(job->handle->doc) : job->number;
  if (job->handle == job->source) {
    FPDF_DOCUMENT scratch = FPDF_CreateNewDocument();
    if (scratch == NULL) return BARE_PDFIUM_E_IMPORT;
    bool copied = FPDF_ImportPagesByIndex(scratch, job->source->doc, job->pages, (unsigned long) job->pages_len, 0);
    bool ok = copied && FPDF_ImportPagesByIndex(job->handle->doc, scratch, NULL, 0, at);
    FPDF_CloseDocument(scratch);
    return ok ? NULL : BARE_PDFIUM_E_IMPORT;
  }
  bool ok = FPDF_ImportPagesByIndex(job->handle->doc, job->source->doc, job->pages, (unsigned long) job->pages_len, at);
  return ok ? NULL : BARE_PDFIUM_E_IMPORT;
}

static const char *
bare_pdfium__import_pages_work(bare_pdfium_edit_job_t *job) {
  job->handle->imported = true;
  return bare_pdfium__import_work(job);
}

static void
bare_pdfium__import_setup(js_env_t *env, js_value_t **argv, bare_pdfium_edit_job_t *job) {
  job->source_value = argv[1];
  job->source = bare_pdfium__handle(env, argv[1]);
  job->pages = bare_pdfium__copy_pages(env, argv[2], &job->pages_len);
  int err = js_get_value_int32(env, argv[3], &job->number);
  assert(err == 0);
  job->work = bare_pdfium__import_pages_work;
}

static const char *
bare_pdfium__rotate_work(bare_pdfium_edit_job_t *job) {
  return bare_pdfium__rotate_pages(job->handle->doc, job->pages, job->pages_len, job->number);
}

static void
bare_pdfium__rotate_setup(js_env_t *env, js_value_t **argv, bare_pdfium_edit_job_t *job) {
  job->pages = bare_pdfium__copy_pages(env, argv[1], &job->pages_len);
  int err = js_get_value_int32(env, argv[2], &job->number);
  assert(err == 0);
  job->work = bare_pdfium__rotate_work;
}

static const char *
bare_pdfium__watermark_work(bare_pdfium_edit_job_t *job) {
  if (job->font) job->handle->own_fonts = true;
  return bare_pdfium__watermark_pages(
    job->handle->doc, job->pages, job->pages_len, job->text, job->font, job->font_len, job->size, job->angle, job->color, job->flag
  );
}

static void
bare_pdfium__watermark_setup(js_env_t *env, js_value_t **argv, bare_pdfium_edit_job_t *job) {
  int err;

  job->pages = bare_pdfium__copy_pages(env, argv[1], &job->pages_len);
  job->text = bare_pdfium__utf16(env, argv[2]);

  bool has_font;
  err = js_is_typedarray(env, argv[3], &has_font);
  assert(err == 0);
  if (has_font) {
    void *data;
    err = js_get_typedarray_info(env, argv[3], NULL, &data, &job->font_len, NULL, NULL);
    assert(err == 0);
    job->font = malloc(job->font_len ? job->font_len : 1);
    memcpy(job->font, data, job->font_len);
  }

  err = js_get_value_double(env, argv[4], &job->size);
  assert(err == 0);
  err = js_get_value_double(env, argv[5], &job->angle);
  assert(err == 0);
  err = js_get_value_uint32(env, argv[6], &job->color);
  assert(err == 0);
  err = js_get_value_bool(env, argv[7], &job->flag);
  assert(err == 0);

  job->work = bare_pdfium__watermark_work;
}

static const char *
bare_pdfium__save_work(bare_pdfium_edit_job_t *job) {
  return bare_pdfium__save_document(job->handle, job->flag, &job->data, &job->len);
}

static void
bare_pdfium__save_setup(js_env_t *env, js_value_t **argv, bare_pdfium_edit_job_t *job) {
  int err = js_get_value_bool(env, argv[1], &job->flag);
  assert(err == 0);
  job->work = bare_pdfium__save_work;
  job->result = BARE_PDFIUM_RESULT_BUFFER;
}

static const char *
bare_pdfium__widgets_work(bare_pdfium_edit_job_t *job) {
  return bare_pdfium__form_widgets(job->handle->doc, &job->widgets);
}

static void
bare_pdfium__widgets_setup(js_env_t *env, js_value_t **argv, bare_pdfium_edit_job_t *job) {
  job->work = bare_pdfium__widgets_work;
  job->result = BARE_PDFIUM_RESULT_WIDGETS;
}

static const char *
bare_pdfium__fill_work(bare_pdfium_edit_job_t *job) {
  bare_pdfium_form_walk_t walk = {.entries = job->entries, .entry_count = job->entry_count};
  return bare_pdfium__walk_widgets(job->handle->doc, &walk, bare_pdfium__fill_widget);
}

static void
bare_pdfium__fill_setup(js_env_t *env, js_value_t **argv, bare_pdfium_edit_job_t *job) {
  job->entries = bare_pdfium__entries(env, argv[1], argv[2], &job->entry_count);
  job->work = bare_pdfium__fill_work;
}

static void
bare_pdfium__run_edit(bare_pdfium_edit_job_t *job) {
  bare_pdfium__lock();
  if (job->handle->doc == NULL || (job->source && job->source->doc == NULL)) {
    job->error = BARE_PDFIUM_E_CLOSED;
  } else {
    if (job->work != bare_pdfium__save_work) bare_pdfium__drop_page(job->handle);
    job->error = job->work(job);
  }
  bare_pdfium__unlock();
}

static js_value_t *
bare_pdfium__edit_result(js_env_t *env, bare_pdfium_edit_job_t *job) {
  int err;
  js_value_t *result;

  if (job->result == BARE_PDFIUM_RESULT_BUFFER && job->len > 0) {
    err = js_create_external_arraybuffer(env, job->data, job->len, bare_pdfium__finalize_buffer, NULL, &result);
    assert(err == 0);
    job->data = NULL;
  } else if (job->result == BARE_PDFIUM_RESULT_BUFFER) {
    err = js_create_arraybuffer(env, 0, NULL, &result);
    assert(err == 0);
  } else if (job->result == BARE_PDFIUM_RESULT_WIDGETS) {
    result = bare_pdfium__widgets_result(env, &job->widgets);
  } else {
    err = js_get_undefined(env, &result);
    assert(err == 0);
  }

  return result;
}

static void
bare_pdfium__free_edit(bare_pdfium_edit_job_t *job) {
  free(job->pages);
  free(job->text);
  free(job->font);
  free(job->data);
  bare_pdfium__free_entries(job->entries, job->entry_count);
  bare_pdfium__free_widgets(&job->widgets);
  for (size_t i = 0; i < job->item_count; i++) {
    free(job->items[i].text);
    free(job->items[i].uri);
  }
  free(job->items);
  free(job);
}

static void
bare_pdfium__edit_work(uv_work_t *req) {
  bare_pdfium__run_edit((bare_pdfium_edit_job_t *) req->data);
}

static void
bare_pdfium__edit_done(uv_work_t *req, int status) {
  int err;
  bare_pdfium_edit_job_t *job = (bare_pdfium_edit_job_t *) req->data;
  js_env_t *env = job->env;

  js_handle_scope_t *scope;
  err = js_open_handle_scope(env, &scope);
  assert(err == 0);

  bare_pdfium_doc_t *handle = job->handle;
  bare_pdfium_doc_t *source = job->source_ref ? job->source : NULL;

  if (!handle->exiting && !(source && source->exiting)) {
    err = job->error
            ? js_reject_deferred(env, job->deferred, bare_pdfium__error_value(env, job->error))
            : js_resolve_deferred(env, job->deferred, bare_pdfium__edit_result(env, job));
    assert(err == 0);
  }

  err = js_delete_reference(env, job->ref);
  assert(err == 0);
  if (job->source_ref) {
    err = js_delete_reference(env, job->source_ref);
    assert(err == 0);
  }

  bare_pdfium__free_edit(job);

  handle->pending--;
  bare_pdfium__settle_teardown(handle);
  if (source) {
    source->pending--;
    bare_pdfium__settle_teardown(source);
  }

  err = js_close_handle_scope(env, scope);
  assert(err == 0);
}

static js_value_t *
bare_pdfium__edit(js_env_t *env, js_callback_info_t *info, bare_pdfium_edit_setup_fn setup, bool async) {
  int err;

  size_t argc = 8;
  js_value_t *argv[8];

  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  bare_pdfium_edit_job_t *job = calloc(1, sizeof(bare_pdfium_edit_job_t));
  job->req.data = job;
  job->env = env;
  job->handle = bare_pdfium__handle(env, argv[0]);

  if (job->handle == NULL) {
    free(job);
    bare_pdfium__throw(env, BARE_PDFIUM_E_CLOSED);
    return NULL;
  }

  setup(env, argv, job);

  if (job->source_value && job->source == NULL) {
    bare_pdfium__free_edit(job);
    bare_pdfium__throw(env, BARE_PDFIUM_E_CLOSED);
    return NULL;
  }

  if (!async) {
    bare_pdfium__run_edit(job);
    js_value_t *result = NULL;
    if (job->error) {
      bare_pdfium__throw(env, job->error);
    } else {
      result = bare_pdfium__edit_result(env, job);
    }
    bare_pdfium__free_edit(job);
    return result;
  }

  err = js_create_reference(env, argv[0], 1, &job->ref);
  assert(err == 0);
  job->handle->pending++;
  if (job->source_value) {
    err = js_create_reference(env, job->source_value, 1, &job->source_ref);
    assert(err == 0);
    job->source->pending++;
  }

  js_value_t *promise;
  err = js_create_promise(env, &job->deferred, &promise);
  assert(err == 0);

  err = bare_pdfium__queue_work(env, &job->req, bare_pdfium__edit_work, bare_pdfium__edit_done);
  assert(err == 0);

  return promise;
}

static uint8_t *
bare_pdfium__copy_bytes(js_env_t *env, js_value_t *value, size_t *len) {
  bool is_typedarray = false;
  *len = 0;
  if (js_is_typedarray(env, value, &is_typedarray) != 0 || !is_typedarray) return NULL;
  void *data;
  js_typedarray_type_t type;
  size_t count;
  if (js_get_typedarray_info(env, value, &type, &data, &count, NULL, NULL) != 0 || type != js_uint8array) return NULL;
  *len = count;
  uint8_t *copy = malloc(count ? count : 1);
  if (copy && count) memcpy(copy, data, count);
  return copy;
}

typedef struct {
  const uint8_t *data;
  size_t len;
} bare_pdfium_memory_t;

static int
bare_pdfium__memory_block(void *param, unsigned long position, unsigned char *buf, unsigned long size) {
  bare_pdfium_memory_t *memory = (bare_pdfium_memory_t *) param;
  if (position > memory->len || size > memory->len - position) return 0;
  memcpy(buf, memory->data + position, size);
  return 1;
}

static void
bare_pdfium__set_colors(FPDF_PAGEOBJECT object, uint32_t fill, uint32_t stroke, double line_width) {
  if (fill & 0xff) FPDFPageObj_SetFillColor(object, fill >> 24, (fill >> 16) & 0xff, (fill >> 8) & 0xff, fill & 0xff);
  if (stroke & 0xff) {
    FPDFPageObj_SetStrokeColor(object, stroke >> 24, (stroke >> 16) & 0xff, (stroke >> 8) & 0xff, stroke & 0xff);
    FPDFPageObj_SetStrokeWidth(object, (float) line_width);
  }
}

static FPDF_PAGEOBJECT
bare_pdfium__new_image(FPDF_DOCUMENT doc, FPDF_PAGE page, const uint8_t *data, size_t len, bool jpeg, int pixel_width, int pixel_height) {
  if (data == NULL || len == 0) return NULL;
  if (!jpeg) {
    if (pixel_width <= 0 || pixel_height <= 0) return NULL;
    int64_t pixels = (int64_t) pixel_width * pixel_height;
    if (pixels > BARE_PDFIUM_MAX_PIXELS || (size_t) pixels * 4 > len) return NULL;
  }
  FPDF_PAGEOBJECT object = FPDFPageObj_NewImageObj(doc);
  if (object == NULL) return NULL;

  bool ok;
  if (jpeg) {
    bare_pdfium_memory_t memory = {data, len};
    FPDF_FILEACCESS access = {(unsigned long) len, bare_pdfium__memory_block, &memory};
    ok = FPDFImageObj_LoadJpegFileInline(&page, 1, object, &access);
  } else {
    size_t pixels = (size_t) pixel_width * pixel_height;
    bool opaque = true;
    for (size_t i = 0; i < pixels && opaque; i++)
      opaque = data[i * 4 + 3] == 255;
    FPDF_BITMAP bitmap = FPDFBitmap_Create(pixel_width, pixel_height, opaque ? 0 : 1);
    ok = bitmap != NULL;
    if (ok) {
      uint8_t *buffer = (uint8_t *) FPDFBitmap_GetBuffer(bitmap);
      int stride = FPDFBitmap_GetStride(bitmap);
      for (int y = 0; y < pixel_height; y++) {
        const uint8_t *src = data + (size_t) y * pixel_width * 4;
        uint8_t *dst = buffer + (size_t) y * stride;
        for (int x = 0; x < pixel_width; x++) {
          dst[x * 4 + 0] = src[x * 4 + 2];
          dst[x * 4 + 1] = src[x * 4 + 1];
          dst[x * 4 + 2] = src[x * 4 + 0];
          dst[x * 4 + 3] = src[x * 4 + 3];
        }
      }
      ok = FPDFImageObj_SetBitmap(&page, 1, object, bitmap);
      FPDFBitmap_Destroy(bitmap);
    }
  }

  if (!ok) {
    FPDFPageObj_Destroy(object);
    return NULL;
  }
  return object;
}

static const double BARE_PDFIUM_MAX_IMAGE_POINTS = 14400;

static const char *
bare_pdfium__load_image(bare_pdfium_doc_t *handle, const uint8_t *data, size_t len, bool jpeg, int pixel_width, int pixel_height) {
  if (pixel_width <= 0 || pixel_height <= 0) return BARE_PDFIUM_E_IMAGE;
  double fit = fmin(1, BARE_PDFIUM_MAX_IMAGE_POINTS / fmax(pixel_width, pixel_height));
  double width = pixel_width * fit, height = pixel_height * fit;

  bare_pdfium_image_t *images = realloc(handle->images, (handle->image_count + 1) * sizeof(bare_pdfium_image_t));
  if (images == NULL) return BARE_PDFIUM_E_MEMORY;
  handle->images = images;

  FPDF_DOCUMENT scratch = FPDF_CreateNewDocument();
  if (scratch == NULL) return BARE_PDFIUM_E_MEMORY;
  FPDF_PAGE page = FPDFPage_New(scratch, 0, width, height);
  FPDF_PAGEOBJECT object = page ? bare_pdfium__new_image(scratch, page, data, len, jpeg, pixel_width, pixel_height) : NULL;
  bool ok = object != NULL && FPDFImageObj_SetMatrix(object, width, 0, 0, height, 0, 0);
  if (ok) {
    FPDFPage_InsertObject(page, object);
    ok = FPDFPage_GenerateContent(page);
  } else if (object) {
    FPDFPageObj_Destroy(object);
  }
  FPDF_XOBJECT xobject = ok ? FPDF_NewXObjectFromPage(handle->doc, scratch, 0) : NULL;
  if (page) FPDF_ClosePage(page);
  FPDF_CloseDocument(scratch);
  if (xobject == NULL) return BARE_PDFIUM_E_IMAGE;

  handle->images[handle->image_count++] = (bare_pdfium_image_t){xobject, width, height};
  return NULL;
}

static FPDF_PAGEOBJECT
bare_pdfium__draw_image(bare_pdfium_doc_t *handle, const bare_pdfium_draw_item_t *item) {
  if (item->image < 0 || (size_t) item->image >= handle->image_count) return NULL;
  const bare_pdfium_image_t *image = &handle->images[item->image];
  FPDF_PAGEOBJECT object = FPDF_NewFormObjectFromXObject(image->xobject);
  if (object == NULL) return NULL;
  FPDFPageObj_Transform(object, item->width / image->width, 0, 0, item->height / image->height, item->x, item->y);
  return object;
}

static bool
bare_pdfium__draw_link(FPDF_PAGE page, const bare_pdfium_draw_item_t *item) {
  FPDF_ANNOTATION annot = FPDFPage_CreateAnnot(page, FPDF_ANNOT_LINK);
  if (annot == NULL) return false;
  FS_RECTF rect = {(float) item->x, (float) (item->y + item->height), (float) (item->x + item->width), (float) item->y};
  bool ok = FPDFAnnot_SetRect(annot, &rect) && FPDFAnnot_SetBorder(annot, 0, 0, 0) && FPDFAnnot_SetURI(annot, item->uri);
  FPDFPage_CloseAnnot(annot);
  if (!ok) FPDFPage_RemoveAnnot(page, FPDFPage_GetAnnotCount(page) - 1);
  return ok;
}

static const char *
bare_pdfium__draw_work(bare_pdfium_edit_job_t *job) {
  bare_pdfium_doc_t *handle = job->handle;
  FPDF_PAGE page = FPDF_LoadPage(handle->doc, job->number);
  if (page == NULL) return BARE_PDFIUM_E_PAGE;

  const char *error = NULL;
  for (size_t i = 0; i < job->item_count && error == NULL; i++) {
    const bare_pdfium_draw_item_t *item = &job->items[i];
    FPDF_PAGEOBJECT object = NULL;

    switch (item->kind) {
    case BARE_PDFIUM_DRAW_TEXT:
      if (item->font < 0 || (size_t) item->font >= handle->font_count) {
        error = BARE_PDFIUM_E_FONT_UNKNOWN;
        break;
      }
      object = FPDFPageObj_CreateTextObj(handle->doc, handle->fonts[item->font], (float) item->size);
      if (object == NULL || !FPDFText_SetText(object, (FPDF_WIDESTRING) item->text)) {
        if (object) FPDFPageObj_Destroy(object);
        object = NULL;
        error = BARE_PDFIUM_E_DRAW_TEXT;
        break;
      }
      bare_pdfium__set_colors(object, item->fill, 0, 0);
      FPDFPageObj_Transform(object, 1, 0, 0, 1, item->x, item->y);
      break;
    case BARE_PDFIUM_DRAW_RECT:
      object = FPDFPageObj_CreateNewRect((float) item->x, (float) item->y, (float) item->width, (float) item->height);
      if (object == NULL) {
        error = BARE_PDFIUM_E_DRAW_RECT;
        break;
      }
      bare_pdfium__set_colors(object, item->fill, item->stroke, item->line_width);
      FPDFPath_SetDrawMode(object, (item->fill & 0xff) ? FPDF_FILLMODE_WINDING : FPDF_FILLMODE_NONE, (item->stroke & 0xff) != 0);
      break;
    case BARE_PDFIUM_DRAW_LINE:
      object = FPDFPageObj_CreateNewPath((float) item->x, (float) item->y);
      if (object == NULL || !FPDFPath_LineTo(object, (float) item->x2, (float) item->y2)) {
        if (object) FPDFPageObj_Destroy(object);
        object = NULL;
        error = BARE_PDFIUM_E_DRAW_LINE;
        break;
      }
      bare_pdfium__set_colors(object, 0, item->stroke, item->line_width);
      FPDFPath_SetDrawMode(object, FPDF_FILLMODE_NONE, true);
      break;
    case BARE_PDFIUM_DRAW_IMAGE:
      object = bare_pdfium__draw_image(handle, item);
      if (object == NULL) error = BARE_PDFIUM_E_IMAGE;
      break;
    case BARE_PDFIUM_DRAW_LINK:
      if (!bare_pdfium__draw_link(page, item)) error = BARE_PDFIUM_E_DRAW_LINK;
      break;
    }

    if (object) FPDFPage_InsertObject(page, object);
  }

  if (error == NULL && !FPDFPage_GenerateContent(page)) error = BARE_PDFIUM_E_CONTENT;
  FPDF_ClosePage(page);
  return error;
}

enum {
  BARE_PDFIUM_ITEM_KIND,
  BARE_PDFIUM_ITEM_X,
  BARE_PDFIUM_ITEM_Y,
  BARE_PDFIUM_ITEM_X2,
  BARE_PDFIUM_ITEM_Y2,
  BARE_PDFIUM_ITEM_WIDTH,
  BARE_PDFIUM_ITEM_HEIGHT,
  BARE_PDFIUM_ITEM_SIZE,
  BARE_PDFIUM_ITEM_LINE_WIDTH,
  BARE_PDFIUM_ITEM_FILL,
  BARE_PDFIUM_ITEM_STROKE,
  BARE_PDFIUM_ITEM_FONT,
  BARE_PDFIUM_ITEM_IMAGE,
  BARE_PDFIUM_ITEM_FIELDS
};

static void
bare_pdfium__draw_setup(js_env_t *env, js_value_t **argv, bare_pdfium_edit_job_t *job) {
  int err;

  err = js_get_value_int32(env, argv[1], &job->number);
  assert(err == 0);

  void *data;
  size_t len;
  err = js_get_typedarray_info(env, argv[2], NULL, &data, &len, NULL, NULL);
  assert(err == 0);

  const double *numbers = (const double *) data;
  size_t count = len / BARE_PDFIUM_ITEM_FIELDS;

  job->items = calloc(count ? count : 1, sizeof(bare_pdfium_draw_item_t));
  job->item_count = count;

  for (size_t i = 0; i < count; i++) {
    const double *fields = numbers + i * BARE_PDFIUM_ITEM_FIELDS;

    bare_pdfium_draw_item_t *item = &job->items[i];
    item->kind = (bare_pdfium_draw_kind_t) fields[BARE_PDFIUM_ITEM_KIND];
    item->x = fields[BARE_PDFIUM_ITEM_X];
    item->y = fields[BARE_PDFIUM_ITEM_Y];
    item->x2 = fields[BARE_PDFIUM_ITEM_X2];
    item->y2 = fields[BARE_PDFIUM_ITEM_Y2];
    item->width = fields[BARE_PDFIUM_ITEM_WIDTH];
    item->height = fields[BARE_PDFIUM_ITEM_HEIGHT];
    item->size = fields[BARE_PDFIUM_ITEM_SIZE];
    item->line_width = fields[BARE_PDFIUM_ITEM_LINE_WIDTH];
    item->fill = (uint32_t) fields[BARE_PDFIUM_ITEM_FILL];
    item->stroke = (uint32_t) fields[BARE_PDFIUM_ITEM_STROKE];
    item->font = (int32_t) fields[BARE_PDFIUM_ITEM_FONT];
    item->image = (int32_t) fields[BARE_PDFIUM_ITEM_IMAGE];

    if (item->kind != BARE_PDFIUM_DRAW_TEXT && item->kind != BARE_PDFIUM_DRAW_LINK) continue;

    js_value_t *string;
    err = js_get_element(env, argv[3], (uint32_t) i, &string);
    assert(err == 0);
    if (item->kind == BARE_PDFIUM_DRAW_TEXT) {
      item->text = bare_pdfium__utf16(env, string);
    } else {
      item->uri = bare_pdfium__utf8(env, string);
    }
  }

  job->work = bare_pdfium__draw_work;
}

static int
bare_pdfium__descending(const void *a, const void *b) {
  return *(const int *) b - *(const int *) a;
}

static const char *
bare_pdfium__delete_work(bare_pdfium_edit_job_t *job) {
  qsort(job->pages, job->pages_len, sizeof(int), bare_pdfium__descending);
  for (size_t i = 0; i < job->pages_len; i++) {
    if (i > 0 && job->pages[i] == job->pages[i - 1]) continue;
    FPDFPage_Delete(job->handle->doc, job->pages[i]);
  }
  return NULL;
}

static void
bare_pdfium__delete_setup(js_env_t *env, js_value_t **argv, bare_pdfium_edit_job_t *job) {
  job->pages = bare_pdfium__copy_pages(env, argv[1], &job->pages_len);
  job->work = bare_pdfium__delete_work;
}

static const char *
bare_pdfium__move_work(bare_pdfium_edit_job_t *job) {
  return FPDF_MovePages(job->handle->doc, job->pages, (unsigned long) job->pages_len, job->number) ? NULL : BARE_PDFIUM_E_MOVE;
}

static void
bare_pdfium__move_setup(js_env_t *env, js_value_t **argv, bare_pdfium_edit_job_t *job) {
  job->pages = bare_pdfium__copy_pages(env, argv[1], &job->pages_len);
  int err = js_get_value_int32(env, argv[2], &job->number);
  assert(err == 0);
  job->work = bare_pdfium__move_work;
}

static const char *
bare_pdfium__flatten_work(bare_pdfium_edit_job_t *job) {
  for (size_t i = 0; i < job->pages_len; i++) {
    FPDF_PAGE page = FPDF_LoadPageWithoutContent(job->handle->doc, job->pages[i]);
    if (page == NULL) return BARE_PDFIUM_E_PAGE;
    int result = FPDFPage_Flatten(page, FLAT_NORMALDISPLAY);
    FPDF_ClosePage(page);
    if (result == FLATTEN_FAIL) return BARE_PDFIUM_E_FLATTEN;
  }
  return NULL;
}

static void
bare_pdfium__flatten_setup(js_env_t *env, js_value_t **argv, bare_pdfium_edit_job_t *job) {
  job->pages = bare_pdfium__copy_pages(env, argv[1], &job->pages_len);
  job->work = bare_pdfium__flatten_work;
}

#define BARE_PDFIUM_EDIT(name, setup) \
  static js_value_t *bare_pdfium_##name(js_env_t *env, js_callback_info_t *info) { \
    return bare_pdfium__edit(env, info, setup, false); \
  } \
  static js_value_t *bare_pdfium_##name##_async(js_env_t *env, js_callback_info_t *info) { \
    return bare_pdfium__edit(env, info, setup, true); \
  }

BARE_PDFIUM_EDIT(import_pages, bare_pdfium__import_setup)
BARE_PDFIUM_EDIT(rotate, bare_pdfium__rotate_setup)
BARE_PDFIUM_EDIT(watermark, bare_pdfium__watermark_setup)
BARE_PDFIUM_EDIT(save, bare_pdfium__save_setup)
BARE_PDFIUM_EDIT(form_widgets, bare_pdfium__widgets_setup)
BARE_PDFIUM_EDIT(fill_form, bare_pdfium__fill_setup)
BARE_PDFIUM_EDIT(draw, bare_pdfium__draw_setup)
BARE_PDFIUM_EDIT(delete_pages, bare_pdfium__delete_setup)
BARE_PDFIUM_EDIT(move_pages, bare_pdfium__move_setup)
BARE_PDFIUM_EDIT(flatten, bare_pdfium__flatten_setup)

#undef BARE_PDFIUM_EDIT

static js_value_t *
bare_pdfium_new_page(js_env_t *env, js_callback_info_t *info) {
  int err;

  size_t argc = 4;
  js_value_t *argv[4];

  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  bare_pdfium_doc_t *handle = bare_pdfium__handle(env, argv[0]);
  if (!bare_pdfium__usable(env, handle)) return NULL;

  int32_t index;
  err = js_get_value_int32(env, argv[1], &index);
  assert(err == 0);

  double width, height;
  err = js_get_value_double(env, argv[2], &width);
  assert(err == 0);
  err = js_get_value_double(env, argv[3], &height);
  assert(err == 0);

  bare_pdfium__lock();
  bare_pdfium__drop_page(handle);
  bool added = FPDFPage_Insert(handle->doc, index, width, height);
  bare_pdfium__unlock();

  if (!added) bare_pdfium__throw(env, BARE_PDFIUM_E_ADD_PAGE);

  return NULL;
}

static js_value_t *
bare_pdfium_keep_fonts_whole(js_env_t *env, js_callback_info_t *info) {
  int err;

  size_t argc = 1;
  js_value_t *argv[1];

  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  bare_pdfium_doc_t *handle = bare_pdfium__handle(env, argv[0]);
  if (!bare_pdfium__usable(env, handle)) return NULL;

  bare_pdfium__lock();
  handle->whole_fonts = true;
  bare_pdfium__unlock();

  return NULL;
}

static js_value_t *
bare_pdfium_load_font(js_env_t *env, js_callback_info_t *info) {
  int err;

  size_t argc = 2;
  js_value_t *argv[2];

  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  bare_pdfium_doc_t *handle = bare_pdfium__handle(env, argv[0]);
  if (!bare_pdfium__usable(env, handle)) return NULL;

  bool is_bytes;
  err = js_is_typedarray(env, argv[1], &is_bytes);
  assert(err == 0);

  uint8_t *data = NULL;
  size_t len = 0;
  char name[64] = {0};
  if (is_bytes) {
    data = bare_pdfium__copy_bytes(env, argv[1], &len);
  } else {
    size_t written;
    err = js_get_value_string_utf8(env, argv[1], (utf8_t *) name, sizeof(name) - 1, &written);
    assert(err == 0);
    name[written] = '\0';
  }

  int32_t index = -1;

  bare_pdfium__lock();
  FPDF_FONT font = is_bytes
                     ? FPDFText_LoadFont(handle->doc, data, (uint32_t) len, FPDF_FONT_TRUETYPE, true)
                     : FPDFText_LoadStandardFont(handle->doc, name);
  if (font) {
    FPDF_FONT *fonts = realloc(handle->fonts, (handle->font_count + 1) * sizeof(FPDF_FONT));
    if (fonts) {
      handle->fonts = fonts;
      handle->fonts[handle->font_count] = font;
      index = (int32_t) handle->font_count++;
      if (is_bytes) handle->own_fonts = true;
    } else {
      FPDFFont_Close(font);
    }
  }
  bare_pdfium__unlock();

  free(data);

  if (index < 0) {
    bare_pdfium__throw(env, BARE_PDFIUM_E_FONT_LOAD);
    return NULL;
  }

  js_value_t *result;
  err = js_create_int32(env, index, &result);
  assert(err == 0);
  return result;
}

static js_value_t *
bare_pdfium_glyph_width(js_env_t *env, js_callback_info_t *info) {
  int err;

  size_t argc = 3;
  js_value_t *argv[3];

  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  bare_pdfium_doc_t *handle = bare_pdfium__handle(env, argv[0]);
  if (!bare_pdfium__usable(env, handle)) return NULL;

  int32_t index;
  err = js_get_value_int32(env, argv[1], &index);
  assert(err == 0);

  uint32_t code;
  err = js_get_value_uint32(env, argv[2], &code);
  assert(err == 0);

  float width = 0;
  bool known = true;

  bare_pdfium__lock();
  if (index < 0 || (size_t) index >= handle->font_count) {
    known = false;
  } else if (!FPDFFont_GetGlyphWidth(handle->fonts[index], code, 1000, &width)) {
    width = 0;
  }
  bare_pdfium__unlock();

  if (!known) {
    bare_pdfium__throw(env, BARE_PDFIUM_E_FONT_UNKNOWN);
    return NULL;
  }

  js_value_t *result;
  err = js_create_double(env, width, &result);
  assert(err == 0);
  return result;
}

static js_value_t *
bare_pdfium_font_metrics(js_env_t *env, js_callback_info_t *info) {
  int err;

  size_t argc = 3;
  js_value_t *argv[3];

  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  bare_pdfium_doc_t *handle = bare_pdfium__handle(env, argv[0]);
  if (!bare_pdfium__usable(env, handle)) return NULL;

  int32_t index;
  err = js_get_value_int32(env, argv[1], &index);
  assert(err == 0);

  float ascent = 0, descent = 0;
  bool known = true;

  bare_pdfium__lock();
  if (index < 0 || (size_t) index >= handle->font_count) {
    known = false;
  } else {
    FPDFFont_GetAscent(handle->fonts[index], 1000, &ascent);
    FPDFFont_GetDescent(handle->fonts[index], 1000, &descent);
  }
  bare_pdfium__unlock();

  if (!known) {
    bare_pdfium__throw(env, BARE_PDFIUM_E_FONT_UNKNOWN);
    return NULL;
  }

  double *out = bare_pdfium__doubles(env, argv[2]);
  out[0] = ascent;
  out[1] = descent;

  return NULL;
}

#if !defined(__wasm__)
static void
bare_pdfium__on_env_teardown(void *data) {
  bare_pdfium__lock();
  bare_pdfium_envs--;
  bare_pdfium__maybe_destroy();
  bare_pdfium__unlock();
}
#endif

static js_value_t *
bare_pdfium__string_or_null(js_env_t *env, bare_pdfium_string_t string) {
  js_value_t *result;
  int err = string.text ? js_create_string_utf16le(env, (const utf16_t *) string.text, string.units, &result) : js_get_null(env, &result);
  assert(err == 0);
  return result;
}

static bare_pdfium_doc_t *
bare_pdfium__read_args(js_env_t *env, js_callback_info_t *info, size_t expected, js_value_t **argv) {
  size_t argc = expected;
  int err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);
  bare_pdfium_doc_t *handle = bare_pdfium__handle(env, argv[0]);
  return bare_pdfium__usable(env, handle) ? handle : NULL;
}

typedef struct {
  FPDF_DOCUMENT doc;
  const char *tag;
  int page_index;
} bare_pdfium_string_source_t;

static unsigned long
bare_pdfium__meta_text(void *context, void *buffer, unsigned long bytes) {
  bare_pdfium_string_source_t *source = (bare_pdfium_string_source_t *) context;
  return FPDF_GetMetaText(source->doc, source->tag, buffer, bytes);
}

static unsigned long
bare_pdfium__label_text(void *context, void *buffer, unsigned long bytes) {
  bare_pdfium_string_source_t *source = (bare_pdfium_string_source_t *) context;
  return FPDF_GetPageLabel(source->doc, source->page_index, buffer, bytes);
}

static js_value_t *
bare_pdfium_metadata(js_env_t *env, js_callback_info_t *info) {
  js_value_t *argv[1];
  bare_pdfium_doc_t *handle = bare_pdfium__read_args(env, info, 1, argv);
  if (handle == NULL) return NULL;

  static const char *tags[] = {"Title", "Author", "Subject", "Keywords", "Creator", "Producer", "CreationDate", "ModDate"};
  bare_pdfium_string_buffer_t buffers[8];
  bare_pdfium_string_t values[8];

  bare_pdfium__lock();
  for (int i = 0; i < 8; i++) {
    bare_pdfium_string_source_t source = {.doc = handle->doc, .tag = tags[i]};
    values[i] = bare_pdfium__read_string(&buffers[i], bare_pdfium__meta_text, &source);
  }
  bare_pdfium__unlock();

  js_value_t *result;
  int err = js_create_array_with_length(env, 8, &result);
  assert(err == 0);
  for (uint32_t i = 0; i < 8; i++) {
    err = js_set_element(env, result, i, bare_pdfium__string_or_null(env, values[i]));
    assert(err == 0);
    free(buffers[i].heap);
  }
  return result;
}

static js_value_t *
bare_pdfium_page_label(js_env_t *env, js_callback_info_t *info) {
  js_value_t *argv[2];
  bare_pdfium_doc_t *handle = bare_pdfium__read_args(env, info, 2, argv);
  if (handle == NULL) return NULL;
  int32_t page_index;
  int err = js_get_value_int32(env, argv[1], &page_index);
  assert(err == 0);

  bare_pdfium_string_buffer_t buffer;
  bare_pdfium_string_source_t source = {.doc = handle->doc, .page_index = page_index};
  bare_pdfium__lock();
  bare_pdfium_string_t label = bare_pdfium__read_string(&buffer, bare_pdfium__label_text, &source);
  bare_pdfium__unlock();

  js_value_t *result = bare_pdfium__string_or_null(env, label);
  free(buffer.heap);
  return result;
}

static js_value_t *
bare_pdfium_page_rotation(js_env_t *env, js_callback_info_t *info) {
  js_value_t *argv[2];
  bare_pdfium_doc_t *handle = bare_pdfium__read_args(env, info, 2, argv);
  if (handle == NULL) return NULL;
  int32_t page_index;
  int err = js_get_value_int32(env, argv[1], &page_index);
  assert(err == 0);

  bare_pdfium__lock();
  bool kept;
  FPDF_PAGE page = bare_pdfium__page_without_content(handle, page_index, &kept);
  int turns = page ? FPDFPage_GetRotation(page) : -1;
  if (page && !kept) FPDF_ClosePage(page);
  bare_pdfium__unlock();
  if (turns < 0) {
    bare_pdfium__throw(env, BARE_PDFIUM_E_PAGE);
    return NULL;
  }

  js_value_t *result;
  err = js_create_int32(env, turns * 90, &result);
  assert(err == 0);
  return result;
}

static js_value_t *
bare_pdfium_page_box(js_env_t *env, js_callback_info_t *info) {
  js_value_t *argv[3];
  bare_pdfium_doc_t *handle = bare_pdfium__read_args(env, info, 3, argv);
  if (handle == NULL) return NULL;
  int32_t page_index;
  int err = js_get_value_int32(env, argv[1], &page_index);
  assert(err == 0);

  bare_pdfium__lock();
  bool kept;
  FPDF_PAGE page = bare_pdfium__page_without_content(handle, page_index, &kept);
  FS_RECTF rect;
  bool found = page && FPDF_GetPageBoundingBox(page, &rect);
  if (page && !kept) FPDF_ClosePage(page);
  bare_pdfium__unlock();
  if (!found) {
    bare_pdfium__throw(env, BARE_PDFIUM_E_PAGE);
    return NULL;
  }

  bare_pdfium_box_t box = {rect.left, rect.bottom, rect.right, rect.top};
  bare_pdfium__box_numbers(&box, bare_pdfium__doubles(env, argv[2]));
  return NULL;
}

static const size_t BARE_PDFIUM_MAX_OUTLINE = 65536;
static const int BARE_PDFIUM_MAX_OUTLINE_DEPTH = 64;

typedef struct {
  int32_t *items;
  size_t count;
  size_t capacity;
  bare_pdfium_text_t titles;
} bare_pdfium_outline_t;

static int
bare_pdfium__dest_page(FPDF_DOCUMENT doc, FPDF_DEST dest, FPDF_ACTION action) {
  if (dest == NULL && action && FPDFAction_GetType(action) == PDFACTION_GOTO) dest = FPDFAction_GetDest(doc, action);
  return dest ? FPDFDest_GetDestPageIndex(doc, dest) : -1;
}

static unsigned long
bare_pdfium__bookmark_title(void *context, void *buffer, unsigned long bytes) {
  return FPDFBookmark_GetTitle((FPDF_BOOKMARK) context, buffer, bytes);
}

static void
bare_pdfium__walk_outline(FPDF_DOCUMENT doc, FPDF_BOOKMARK parent, int32_t parent_index, int depth, bare_pdfium_outline_t *outline) {
  if (depth >= BARE_PDFIUM_MAX_OUTLINE_DEPTH) return;
  for (FPDF_BOOKMARK bookmark = FPDFBookmark_GetFirstChild(doc, parent); bookmark && outline->count < BARE_PDFIUM_MAX_OUTLINE; bookmark = FPDFBookmark_GetNextSibling(doc, bookmark)) {
    if (outline->count == outline->capacity) {
      size_t capacity = outline->capacity ? outline->capacity * 2 : 32;
      int32_t *items = realloc(outline->items, capacity * 3 * sizeof(int32_t));
      if (items == NULL) return;
      outline->items = items;
      outline->capacity = capacity;
    }
    bare_pdfium_string_buffer_t buffer;
    bare_pdfium_string_t title = bare_pdfium__read_string(&buffer, bare_pdfium__bookmark_title, bookmark);
    bare_pdfium__text_append(&outline->titles, title.text, title.units);
    free(buffer.heap);
    int32_t index = (int32_t) outline->count++;
    int32_t *item = outline->items + (size_t) index * 3;
    item[0] = bare_pdfium__dest_page(doc, FPDFBookmark_GetDest(doc, bookmark), FPDFBookmark_GetAction(bookmark));
    item[1] = parent_index;
    item[2] = outline->titles.failed ? 0 : (int32_t) title.units;
    bare_pdfium__walk_outline(doc, bookmark, index, depth + 1, outline);
  }
}

static js_value_t *
bare_pdfium_outline(js_env_t *env, js_callback_info_t *info) {
  js_value_t *argv[1];
  bare_pdfium_doc_t *handle = bare_pdfium__read_args(env, info, 1, argv);
  if (handle == NULL) return NULL;

  bare_pdfium_outline_t outline = {0};
  bare_pdfium__lock();
  bare_pdfium__walk_outline(handle->doc, NULL, -1, 0, &outline);
  bare_pdfium__unlock();

  int err;
  js_value_t *result;
  err = js_create_array_with_length(env, 2, &result);
  assert(err == 0);
  void *data;
  js_value_t *items = bare_pdfium__typedarray(env, js_int32array, sizeof(int32_t), outline.count * 3, &data);
  if (outline.count) memcpy(data, outline.items, outline.count * 3 * sizeof(int32_t));
  err = js_set_element(env, result, 0, items);
  assert(err == 0);
  err = js_set_element(env, result, 1, bare_pdfium__text_value(env, &outline.titles));
  assert(err == 0);
  free(outline.items);
  free(outline.titles.units);
  return result;
}

typedef struct {
  bare_pdfium_box_t box;
  char *uri;
  int page;
} bare_pdfium_link_t;

static js_value_t *
bare_pdfium_links(js_env_t *env, js_callback_info_t *info) {
  js_value_t *argv[2];
  bare_pdfium_doc_t *handle = bare_pdfium__read_args(env, info, 2, argv);
  if (handle == NULL) return NULL;
  int32_t page_index;
  int err = js_get_value_int32(env, argv[1], &page_index);
  assert(err == 0);

  bare_pdfium__lock();
  bool kept;
  FPDF_PAGE page = bare_pdfium__page_without_content(handle, page_index, &kept);
  if (page == NULL) {
    bare_pdfium__unlock();
    bare_pdfium__throw(env, BARE_PDFIUM_E_PAGE);
    return NULL;
  }
  bare_pdfium_link_t *links = NULL;
  size_t count = 0, capacity = 0;
  int position = 0;
  FPDF_LINK link;
  while (count < 100000 && FPDFLink_Enumerate(page, &position, &link)) {
    if (count == capacity) {
      capacity = capacity ? capacity * 2 : 16;
      bare_pdfium_link_t *grown = realloc(links, capacity * sizeof(bare_pdfium_link_t));
      if (grown == NULL) break;
      links = grown;
    }
    FS_RECTF rect = {0, 0, 0, 0};
    FPDFLink_GetAnnotRect(link, &rect);
    FPDF_ACTION action = FPDFLink_GetAction(link);
    char *uri = NULL;
    if (action && FPDFAction_GetType(action) == PDFACTION_URI) {
      unsigned long bytes = FPDFAction_GetURIPath(handle->doc, action, NULL, 0);
      uri = bytes > 1 ? malloc(bytes) : NULL;
      if (uri) FPDFAction_GetURIPath(handle->doc, action, uri, bytes);
    }
    links[count++] = (bare_pdfium_link_t){
      .box = {fmin(rect.left, rect.right), fmin(rect.bottom, rect.top), fmax(rect.left, rect.right), fmax(rect.bottom, rect.top)},
      .uri = uri,
      .page = bare_pdfium__dest_page(handle->doc, FPDFLink_GetDest(handle->doc, link), action),
    };
  }
  if (!kept) FPDF_ClosePage(page);
  bare_pdfium__unlock();

  js_value_t *result;
  err = js_create_array_with_length(env, count + 1, &result);
  assert(err == 0);
  void *data;
  js_value_t *numbers = bare_pdfium__typedarray(env, js_float64array, sizeof(double), count * 5, &data);
  err = js_set_element(env, result, 0, numbers);
  assert(err == 0);
  for (size_t i = 0; i < count; i++) {
    double *out = (double *) data + i * 5;
    bare_pdfium__box_numbers(&links[i].box, out);
    out[4] = links[i].page;
    js_value_t *uri;
    err = links[i].uri ? js_create_string_utf8(env, (const utf8_t *) links[i].uri, strlen(links[i].uri), &uri) : js_get_null(env, &uri);
    assert(err == 0);
    err = js_set_element(env, result, (uint32_t) i + 1, uri);
    assert(err == 0);
    free(links[i].uri);
  }
  free(links);
  return result;
}

typedef struct {
  int32_t *hits;
  size_t hit_count, hit_capacity;
  bare_pdfium_box_t *rects;
  size_t rect_count, rect_capacity;
} bare_pdfium_hits_t;

static bool
bare_pdfium__add_hit(bare_pdfium_hits_t *hits, FPDF_TEXTPAGE text_page, int index, int length) {
  if (hits->hit_count == hits->hit_capacity) {
    size_t capacity = hits->hit_capacity ? hits->hit_capacity * 2 : 16;
    int32_t *grown = realloc(hits->hits, capacity * 3 * sizeof(int32_t));
    if (grown == NULL) return false;
    hits->hits = grown;
    hits->hit_capacity = capacity;
  }
  int rects = FPDFText_CountRects(text_page, index, length);
  int32_t *hit = hits->hits + hits->hit_count++ * 3;
  hit[0] = index;
  hit[1] = length;
  hit[2] = 0;
  for (int r = 0; r < rects; r++) {
    double left, top, right, bottom;
    if (!FPDFText_GetRect(text_page, r, &left, &top, &right, &bottom)) continue;
    if (hits->rect_count == hits->rect_capacity) {
      size_t capacity = hits->rect_capacity ? hits->rect_capacity * 2 : 32;
      bare_pdfium_box_t *grown = realloc(hits->rects, capacity * sizeof(bare_pdfium_box_t));
      if (grown == NULL) return false;
      hits->rects = grown;
      hits->rect_capacity = capacity;
    }
    hits->rects[hits->rect_count++] = (bare_pdfium_box_t){fmin(left, right), fmin(bottom, top), fmax(left, right), fmax(bottom, top)};
    hit[2]++;
  }
  return true;
}

static js_value_t *
bare_pdfium_find_text(js_env_t *env, js_callback_info_t *info) {
  js_value_t *argv[4];
  bare_pdfium_doc_t *handle = bare_pdfium__read_args(env, info, 4, argv);
  if (handle == NULL) return NULL;
  int32_t page_index;
  int err = js_get_value_int32(env, argv[1], &page_index);
  assert(err == 0);
  utf16_t *query = bare_pdfium__utf16(env, argv[2]);
  uint32_t flags;
  err = js_get_value_uint32(env, argv[3], &flags);
  assert(err == 0);

  bare_pdfium_hits_t hits = {0};
  const char *error = NULL;
  bare_pdfium__lock();
  FPDF_PAGE page = bare_pdfium__page(handle, page_index);
  FPDF_TEXTPAGE text_page = page ? bare_pdfium__text_page(handle, page) : NULL;
  FPDF_SCHHANDLE search = text_page ? FPDFText_FindStart(text_page, (FPDF_WIDESTRING) query, flags, 0) : NULL;
  if (search == NULL) {
    error = page == NULL ? BARE_PDFIUM_E_PAGE : BARE_PDFIUM_E_SEARCH;
  } else {
    while (hits.hit_count < 10000 && FPDFText_FindNext(search)) {
      if (!bare_pdfium__add_hit(&hits, text_page, FPDFText_GetSchResultIndex(search), FPDFText_GetSchCount(search))) {
        error = BARE_PDFIUM_E_MEMORY;
        break;
      }
    }
    FPDFText_FindClose(search);
  }
  bare_pdfium__unlock();
  free(query);

  js_value_t *result = NULL;
  if (error) {
    bare_pdfium__throw(env, error);
  } else {
    err = js_create_array_with_length(env, 2, &result);
    assert(err == 0);
    void *data;
    js_value_t *items = bare_pdfium__typedarray(env, js_int32array, sizeof(int32_t), hits.hit_count * 3, &data);
    if (hits.hit_count) memcpy(data, hits.hits, hits.hit_count * 3 * sizeof(int32_t));
    err = js_set_element(env, result, 0, items);
    assert(err == 0);
    err = js_set_element(env, result, 1, bare_pdfium__boxes_value(env, hits.rects, hits.rect_count));
    assert(err == 0);
  }
  free(hits.hits);
  free(hits.rects);
  return result;
}

typedef struct {
  float left, right, bottom, top, y;
  uint32_t unicode;
} bare_pdfium_glyph_t;

static bool
bare_pdfium__overlaps(const bare_pdfium_glyph_t *glyph, float left, float bottom, float right, float top) {
  float l = left < glyph->left ? glyph->left : left;
  float b = bottom < glyph->bottom ? glyph->bottom : bottom;
  float r = glyph->right < right ? glyph->right : right;
  float t = glyph->top < top ? glyph->top : top;
  if (l > r || b > t) return false;
  return !(l >= r || b >= t);
}

static void
bare_pdfium__append_unicode(bare_pdfium_text_t *text, uint32_t unicode) {
  unsigned short units[2];
  if (unicode >= 0x10000 && unicode <= 0x10ffff) {
    unicode -= 0x10000;
    units[0] = (unsigned short) (0xd800 | ((unicode >> 10) & 0x3ff));
    units[1] = (unsigned short) (0xdc00 | (unicode & 0x3ff));
    bare_pdfium__text_append(text, units, 2);
  } else {
    units[0] = (unsigned short) unicode;
    bare_pdfium__text_append(text, units, 1);
  }
}

static size_t
bare_pdfium__span_text(const bare_pdfium_glyph_t *glyphs, int count, float left, float bottom, float right, float top, bare_pdfium_text_t *text) {
  static const unsigned short line_break[2] = {'\r', '\n'};
  static const unsigned short space[1] = {' '};
  size_t start = text->count;
  float posy = 0;
  bool contains_previous = false;
  bool add_line_feed = false;
  for (int i = 0; i < count; i++) {
    const bare_pdfium_glyph_t *glyph = &glyphs[i];
    if (bare_pdfium__overlaps(glyph, left, bottom, right, top)) {
      if (fabsf(posy - glyph->y) > 0 && !contains_previous && add_line_feed) {
        posy = glyph->y;
        if (text->count > start) bare_pdfium__text_append(text, line_break, 2);
      }
      contains_previous = true;
      add_line_feed = false;
      if (glyph->unicode) bare_pdfium__append_unicode(text, glyph->unicode);
    } else if (glyph->unicode == ' ') {
      if (contains_previous) {
        bare_pdfium__text_append(text, space, 1);
        contains_previous = false;
        add_line_feed = false;
      }
    } else {
      contains_previous = false;
      add_line_feed = true;
    }
  }
  return text->count - start;
}

static js_value_t *
bare_pdfium_text_spans(js_env_t *env, js_callback_info_t *info) {
  js_value_t *argv[2];
  bare_pdfium_doc_t *handle = bare_pdfium__read_args(env, info, 2, argv);
  if (handle == NULL) return NULL;
  int32_t page_index;
  int err = js_get_value_int32(env, argv[1], &page_index);
  assert(err == 0);

  bare_pdfium_box_t *boxes = NULL;
  int32_t *lengths = NULL;
  size_t spans = 0;
  bare_pdfium_text_t text = {0};
  const char *error = NULL;
  bare_pdfium__lock();
  FPDF_PAGE page = bare_pdfium__page(handle, page_index);
  FPDF_TEXTPAGE text_page = page ? bare_pdfium__text_page(handle, page) : NULL;
  if (text_page == NULL) {
    error = BARE_PDFIUM_E_PAGE;
  } else {
    int count = FPDFText_CountChars(text_page);
    int rects = FPDFText_CountRects(text_page, 0, -1);
    bare_pdfium_glyph_t *glyphs = count > 0 ? malloc((size_t) count * sizeof(bare_pdfium_glyph_t)) : NULL;
    if (rects > 0) {
      boxes = malloc((size_t) rects * sizeof(bare_pdfium_box_t));
      lengths = malloc((size_t) rects * sizeof(int32_t));
    }
    if ((count > 0 && glyphs == NULL) || (rects > 0 && (boxes == NULL || lengths == NULL))) error = BARE_PDFIUM_E_MEMORY;
    for (int i = 0; i < count && error == NULL; i++) {
      double left = 0, right = 0, bottom = 0, top = 0, x = 0, y = 0;
      FPDFText_GetCharBox(text_page, i, &left, &right, &bottom, &top);
      FPDFText_GetCharOrigin(text_page, i, &x, &y);
      bare_pdfium_glyph_t *glyph = &glyphs[i];
      glyph->left = (float) (left > right ? right : left);
      glyph->right = (float) (left > right ? left : right);
      glyph->bottom = (float) (bottom > top ? top : bottom);
      glyph->top = (float) (bottom > top ? bottom : top);
      glyph->y = (float) y;
      glyph->unicode = FPDFText_GetUnicode(text_page, i);
    }
    for (int r = 0; r < rects && error == NULL; r++) {
      double left, top, right, bottom;
      if (!FPDFText_GetRect(text_page, r, &left, &top, &right, &bottom)) continue;
      float l = (float) left, b = (float) bottom, rt = (float) right, t = (float) top;
      if (l > rt) {
        float swap = l;
        l = rt;
        rt = swap;
      }
      if (b > t) {
        float swap = b;
        b = t;
        t = swap;
      }
      boxes[spans] = (bare_pdfium_box_t){fmin(left, right), fmin(bottom, top), fmax(left, right), fmax(bottom, top)};
      lengths[spans] = (int32_t) bare_pdfium__span_text(glyphs, count, l, b, rt, t, &text);
      spans++;
    }
    free(glyphs);
    if (text.failed) error = BARE_PDFIUM_E_MEMORY;
  }
  bare_pdfium__unlock();

  js_value_t *result = NULL;
  if (error) {
    bare_pdfium__throw(env, error);
  } else {
    err = js_create_array_with_length(env, 3, &result);
    assert(err == 0);
    err = js_set_element(env, result, 0, bare_pdfium__boxes_value(env, boxes, spans));
    assert(err == 0);
    void *data;
    js_value_t *counts = bare_pdfium__typedarray(env, js_int32array, sizeof(int32_t), spans, &data);
    if (spans) memcpy(data, lengths, spans * sizeof(int32_t));
    err = js_set_element(env, result, 1, counts);
    assert(err == 0);
    err = js_set_element(env, result, 2, bare_pdfium__text_value(env, &text));
    assert(err == 0);
  }
  free(boxes);
  free(lengths);
  free(text.units);
  return result;
}

// One box per UTF-16 unit of FPDFText_GetText's output, which leaves out the characters
// PDFium does not print and, where wchar_t is 32 bits, the supplementary ones.
static const char *
bare_pdfium__char_boxes(bare_pdfium_doc_t *handle, int page_index, float **boxes, size_t *units) {
  *boxes = NULL;
  *units = 0;

  FPDF_PAGE page = bare_pdfium__page(handle, page_index);
  if (page == NULL) return BARE_PDFIUM_E_PAGE;

  FPDF_TEXTPAGE text_page = bare_pdfium__text_page(handle, page);
  if (text_page == NULL) return BARE_PDFIUM_E_TEXT_PAGE;

  const char *error = NULL;
  int count = FPDFText_CountChars(text_page);
  if (count > 0) {
    *boxes = calloc((size_t) count * 4, sizeof(float));
    if (*boxes == NULL) error = BARE_PDFIUM_E_MEMORY;
  }

  for (int i = 0; i < count && error == NULL; i++) {
    unsigned int unicode = FPDFText_GetUnicode(text_page, i);
    if (FPDFText_GetTextIndexFromCharIndex(text_page, i) < 0 || (unicode > 0xffff && unicode <= 0x10ffff)) continue;
    float *box = *boxes + 4 * (*units)++;
    double left, right, bottom, top;
    if (FPDFText_IsGenerated(text_page, i) == 1 || !FPDFText_GetCharBox(text_page, i, &left, &right, &bottom, &top)) continue;
    box[0] = (float) fmin(left, right);
    box[1] = (float) fmin(bottom, top);
    box[2] = (float) fabs(right - left);
    box[3] = (float) fabs(top - bottom);
  }

  return error;
}

static js_value_t *
bare_pdfium__boxes_result(js_env_t *env, const float *boxes, size_t units) {
  int err;
  void *data;
  js_value_t *buffer, *result;
  err = js_create_arraybuffer(env, units * 4 * sizeof(float), &data, &buffer);
  assert(err == 0);
  if (units) memcpy(data, boxes, units * 4 * sizeof(float));
  err = js_create_typedarray(env, js_float32array, units * 4, buffer, 0, &result);
  assert(err == 0);
  return result;
}

static js_value_t *
bare_pdfium_char_boxes(js_env_t *env, js_callback_info_t *info) {
  js_value_t *argv[2];
  bare_pdfium_doc_t *handle = bare_pdfium__read_args(env, info, 2, argv);
  if (handle == NULL) return NULL;
  int32_t page_index;
  int err = js_get_value_int32(env, argv[1], &page_index);
  assert(err == 0);

  float *boxes;
  size_t units;
  bare_pdfium__lock();
  const char *error = bare_pdfium__char_boxes(handle, page_index, &boxes, &units);
  bare_pdfium__unlock();

  if (error) {
    free(boxes);
    bare_pdfium__throw(env, error);
    return NULL;
  }

  js_value_t *result = bare_pdfium__boxes_result(env, boxes, units);
  free(boxes);

  return result;
}

static void
bare_pdfium__boxes_work(uv_work_t *req) {
  bare_pdfium_job_t *job = (bare_pdfium_job_t *) req->data;
  bare_pdfium__lock();
  job->error = job->handle->doc
                 ? bare_pdfium__char_boxes(job->handle, job->page_index, &job->boxes, &job->units)
                 : BARE_PDFIUM_E_CLOSED;
  bare_pdfium__unlock();
}

static void
bare_pdfium__boxes_done(uv_work_t *req, int status) {
  int err;
  bare_pdfium_job_t *job = (bare_pdfium_job_t *) req->data;
  js_env_t *env = job->env;

  js_handle_scope_t *scope;
  err = js_open_handle_scope(env, &scope);
  assert(err == 0);

  js_value_t *result = job->error || job->handle->exiting ? NULL : bare_pdfium__boxes_result(env, job->boxes, job->units);
  bare_pdfium__settle_job(job, result);

  err = js_close_handle_scope(env, scope);
  assert(err == 0);
}

static js_value_t *
bare_pdfium_char_boxes_async(js_env_t *env, js_callback_info_t *info) {
  int err;

  size_t argc = 2;
  js_value_t *argv[2];

  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  int64_t page_index;
  err = js_get_value_int64(env, argv[1], &page_index);
  assert(err == 0);

  if (bare_pdfium__handle(env, argv[0]) == NULL) {
    bare_pdfium__throw(env, BARE_PDFIUM_E_CLOSED);
    return NULL;
  }

  bare_pdfium_job_t *job;
  js_value_t *promise = bare_pdfium__queue_job(env, argv[0], page_index, &job);

  err = bare_pdfium__queue_work(env, &job->req, bare_pdfium__boxes_work, bare_pdfium__boxes_done);
  assert(err == 0);

  return promise;
}

static js_value_t *
bare_pdfium_load_image(js_env_t *env, js_callback_info_t *info) {
  int err;

  size_t argc = 5;
  js_value_t *argv[5];

  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  bare_pdfium_doc_t *handle = bare_pdfium__handle(env, argv[0]);
  if (!bare_pdfium__usable(env, handle)) return NULL;

  void *data;
  size_t len;
  err = js_get_typedarray_info(env, argv[1], NULL, &data, &len, NULL, NULL);
  assert(err == 0);

  bool jpeg;
  err = js_get_value_bool(env, argv[2], &jpeg);
  assert(err == 0);

  int32_t pixel_width, pixel_height;
  err = js_get_value_int32(env, argv[3], &pixel_width);
  assert(err == 0);
  err = js_get_value_int32(env, argv[4], &pixel_height);
  assert(err == 0);

  bare_pdfium__lock();
  const char *error = bare_pdfium__load_image(handle, (const uint8_t *) data, len, jpeg, pixel_width, pixel_height);
  size_t index = handle->image_count - 1;
  bare_pdfium__unlock();

  if (error) {
    bare_pdfium__throw(env, error);
    return NULL;
  }

  js_value_t *result;
  err = js_create_uint32(env, (uint32_t) index, &result);
  assert(err == 0);
  return result;
}

#define BARE_PDFIUM_PNG_MAX_SIDE     1000000
#define BARE_PDFIUM_PNG_MAX_PIXELS   40000000
#define BARE_PDFIUM_PNG_BATCH_BYTES  (128u * 1024 * 1024)
#define BARE_PDFIUM_PNG_MAX_THREADS  8
#define BARE_PDFIUM_PNG_HEADER_BYTES 33

typedef struct {
  const uint8_t *data;
  size_t len;
  uint32_t width;
  uint32_t height;
  uint8_t channels;
  uint8_t *pixels;
  bool chosen;
} bare_pdfium_png_t;

typedef struct {
  bare_pdfium_png_t *items;
  size_t count;
  size_t next;
} bare_pdfium_png_batch_t;

static inline uint32_t
bare_pdfium__png_u32(const uint8_t *bytes) {
  return ((uint32_t) bytes[0] << 24) | ((uint32_t) bytes[1] << 16) | ((uint32_t) bytes[2] << 8) | bytes[3];
}

static bool
bare_pdfium__png_header(bare_pdfium_png_t *png) {
  static const uint8_t signature[8] = {0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a};
  const uint8_t *data = png->data;
  if (data == NULL || png->len < BARE_PDFIUM_PNG_HEADER_BYTES + 12) return false;
  if (memcmp(data, signature, 8) != 0) return false;
  if (bare_pdfium__png_u32(data + 8) != 13 || memcmp(data + 12, "IHDR", 4) != 0) return false;
  if (FPDF_Crc32(data + 12, 17) != bare_pdfium__png_u32(data + 29)) return false;

  uint32_t width = bare_pdfium__png_u32(data + 16);
  uint32_t height = bare_pdfium__png_u32(data + 20);
  if (width == 0 || height == 0 || width > BARE_PDFIUM_PNG_MAX_SIDE || height > BARE_PDFIUM_PNG_MAX_SIDE) return false;
  if ((uint64_t) width * height > BARE_PDFIUM_PNG_MAX_PIXELS) return false;
  if (data[24] != 8 || (data[25] != 2 && data[25] != 6)) return false;
  if (data[26] != 0 || data[27] != 0 || data[28] != 0) return false;

  png->width = width;
  png->height = height;
  png->channels = data[25] == 2 ? 3 : 4;
  return true;
}

static inline uint8_t
bare_pdfium__png_paeth(uint8_t left, uint8_t up, uint8_t corner) {
  int estimate = (int) left + up - corner;
  int from_left = abs(estimate - left);
  int from_up = abs(estimate - up);
  int from_corner = abs(estimate - corner);
  if (from_left <= from_up && from_left <= from_corner) return left;
  return from_up <= from_corner ? up : corner;
}

static bool
bare_pdfium__png_unfilter(uint8_t *raw, size_t row, uint32_t height, size_t step) {
  const uint8_t *prior = NULL;
  for (uint32_t y = 0; y < height; y++) {
    uint8_t *line = raw + (size_t) y * (row + 1);
    uint8_t *cur = line + 1;
    switch (line[0]) {
    case 0:
      break;
    case 1:
      for (size_t i = step; i < row; i++)
        cur[i] = (uint8_t) (cur[i] + cur[i - step]);
      break;
    case 2:
      if (prior) {
        for (size_t i = 0; i < row; i++)
          cur[i] = (uint8_t) (cur[i] + prior[i]);
      }
      break;
    case 3:
      for (size_t i = 0; i < row; i++) {
        unsigned left = i >= step ? cur[i - step] : 0;
        unsigned up = prior ? prior[i] : 0;
        cur[i] = (uint8_t) (cur[i] + ((left + up) >> 1));
      }
      break;
    case 4:
      for (size_t i = 0; i < row; i++) {
        uint8_t left = i >= step ? cur[i - step] : 0;
        uint8_t up = prior ? prior[i] : 0;
        uint8_t corner = i >= step && prior ? prior[i - step] : 0;
        cur[i] = (uint8_t) (cur[i] + bare_pdfium__png_paeth(left, up, corner));
      }
      break;
    default:
      return false;
    }
    prior = cur;
  }
  return true;
}

static bool
bare_pdfium__png_decode(bare_pdfium_png_t *png) {
  const uint8_t *data = png->data;
  size_t len = png->len;

  size_t capacity = 0, segments = 0;
  const void **starts = NULL;
  unsigned long *sizes = NULL;
  uint8_t *buffer = NULL;
  bool seen = false, closed = false, ended = false, decoded = false;

  size_t pos = BARE_PDFIUM_PNG_HEADER_BYTES;
  while (pos < len) {
    if (ended || len - pos < 12) goto done;
    uint32_t size = bare_pdfium__png_u32(data + pos);
    const uint8_t *type = data + pos + 4;
    if (size > len - pos - 12) goto done;
    for (int i = 0; i < 4; i++) {
      uint8_t letter = type[i] | 0x20;
      if (letter < 'a' || letter > 'z') goto done;
    }
    if (FPDF_Crc32(type, (unsigned long) size + 4) != bare_pdfium__png_u32(type + 4 + size)) goto done;

    if (memcmp(type, "IDAT", 4) == 0) {
      if (closed) goto done;
      seen = true;
      if (segments == capacity) {
        size_t grown = capacity ? capacity * 2 : 8;
        const void **next_starts = realloc(starts, grown * sizeof(*starts));
        if (next_starts == NULL) goto done;
        starts = next_starts;
        unsigned long *next_sizes = realloc(sizes, grown * sizeof(*sizes));
        if (next_sizes == NULL) goto done;
        sizes = next_sizes;
        capacity = grown;
      }
      starts[segments] = type + 4;
      sizes[segments] = size;
      segments++;
    } else {
      if (seen) closed = true;
      if (memcmp(type, "IEND", 4) == 0) {
        if (size != 0) goto done;
        ended = true;
      } else if ((type[0] & 0x20) == 0 || memcmp(type, "tRNS", 4) == 0) {
        goto done;
      }
    }
    pos += 12 + (size_t) size;
  }
  if (!ended || !seen) goto done;

  size_t row = (size_t) png->width * png->channels;
  size_t raw_size = (row + 1) * png->height;
  size_t rgba_size = (size_t) png->width * png->height * 4;
  size_t buffer_size = raw_size > rgba_size ? raw_size : rgba_size;
  buffer = malloc(buffer_size);
  if (buffer == NULL) goto done;

  uint8_t *raw = buffer + (buffer_size - raw_size);
  if (!FPDF_InflateSegments(starts, sizes, (unsigned long) segments, raw, (unsigned long) raw_size)) goto done;
  if (!bare_pdfium__png_unfilter(raw, row, png->height, png->channels)) goto done;

  if (png->channels == 4) {
    for (uint32_t y = 0; y < png->height; y++)
      memmove(buffer + (size_t) y * row, raw + (size_t) y * (row + 1) + 1, row);
  } else {
    uint8_t *out = buffer;
    for (uint32_t y = 0; y < png->height; y++) {
      const uint8_t *in = raw + (size_t) y * (row + 1) + 1;
      for (uint32_t x = 0; x < png->width; x++) {
        uint8_t red = in[0], green = in[1], blue = in[2];
        out[0] = red;
        out[1] = green;
        out[2] = blue;
        out[3] = 0xff;
        in += 3;
        out += 4;
      }
    }
  }

  png->pixels = buffer;
  buffer = NULL;
  decoded = true;

done:
  free(buffer);
  free(starts);
  free(sizes);
  return decoded;
}

static void
bare_pdfium__png_work(void *data) {
  bare_pdfium_png_batch_t *batch = (bare_pdfium_png_batch_t *) data;
  for (;;) {
    size_t i = __atomic_fetch_add(&batch->next, 1, __ATOMIC_RELAXED);
    if (i >= batch->count) return;
    bare_pdfium_png_t *png = &batch->items[i];
    if (png->chosen) bare_pdfium__png_decode(png);
  }
}

static js_value_t *
bare_pdfium_decode_pngs(js_env_t *env, js_callback_info_t *info) {
  int err;

  size_t argc = 1;
  js_value_t *argv[1];

  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  uint32_t count;
  err = js_get_array_length(env, argv[0], &count);
  assert(err == 0);

  js_value_t *result;
  err = js_create_array_with_length(env, count, &result);
  assert(err == 0);

  bare_pdfium_png_t *items = count > 0 ? calloc(count, sizeof(bare_pdfium_png_t)) : NULL;
  size_t chosen = 0;
  uint64_t budget = BARE_PDFIUM_PNG_BATCH_BYTES;
  for (uint32_t i = 0; items != NULL && i < count; i++) {
    js_value_t *element;
    err = js_get_element(env, argv[0], i, &element);
    assert(err == 0);

    bool is_typedarray;
    err = js_is_typedarray(env, element, &is_typedarray);
    assert(err == 0);
    if (!is_typedarray) continue;

    void *data;
    size_t len;
    err = js_get_typedarray_info(env, element, NULL, &data, &len, NULL, NULL);
    assert(err == 0);

    bare_pdfium_png_t *png = &items[i];
    png->data = (const uint8_t *) data;
    png->len = len;
    if (!bare_pdfium__png_header(png)) continue;

    uint64_t bytes = (uint64_t) png->width * png->height * 4 + png->height;
    if (chosen > 0 && bytes > budget) continue;
    budget = bytes > budget ? 0 : budget - bytes;
    png->chosen = true;
    chosen++;
  }

  if (chosen > 0) {
    bare_pdfium__lock();
    bare_pdfium__ensure_init();
    bare_pdfium__unlock();

    bare_pdfium_png_batch_t batch = {items, count, 0};
#if defined(__wasm__)
    bare_pdfium__png_work(&batch);
#else
    size_t helpers = uv_available_parallelism() / 2;
    if (helpers > BARE_PDFIUM_PNG_MAX_THREADS) helpers = BARE_PDFIUM_PNG_MAX_THREADS;
    if (helpers > chosen) helpers = chosen;
    helpers = helpers > 0 ? helpers - 1 : 0;

    uv_thread_t threads[BARE_PDFIUM_PNG_MAX_THREADS];
    size_t started = 0;
    for (size_t i = 0; i < helpers; i++) {
      if (uv_thread_create(&threads[started], bare_pdfium__png_work, &batch) == 0) started++;
    }
    bare_pdfium__png_work(&batch);
    for (size_t i = 0; i < started; i++)
      uv_thread_join(&threads[i]);
#endif
  }

  for (uint32_t i = 0; i < count; i++) {
    js_value_t *value;
    bare_pdfium_png_t *png = items ? &items[i] : NULL;
    if (png && png->pixels) {
      js_value_t *width, *height, *buffer;
      err = js_create_uint32(env, png->width, &width);
      assert(err == 0);
      err = js_create_uint32(env, png->height, &height);
      assert(err == 0);
      err = js_create_external_arraybuffer(env, png->pixels, (size_t) png->width * png->height * 4, bare_pdfium__finalize_buffer, NULL, &buffer);
      assert(err == 0);
      err = js_create_array_with_length(env, 3, &value);
      assert(err == 0);
      err = js_set_element(env, value, 0, width);
      assert(err == 0);
      err = js_set_element(env, value, 1, height);
      assert(err == 0);
      err = js_set_element(env, value, 2, buffer);
      assert(err == 0);
    } else {
      err = js_get_null(env, &value);
      assert(err == 0);
    }
    err = js_set_element(env, result, i, value);
    assert(err == 0);
  }

  free(items);

  return result;
}

// PDFium's edit API creates no Type 3 font, but copies in one used by a page it places as a form
static const char *
bare_pdfium__load_form(bare_pdfium_doc_t *handle, const uint8_t *data, size_t len) {
  if (len == 0 || len > INT32_MAX) return BARE_PDFIUM_E_XOBJECT;

  bare_pdfium_image_t *images = realloc(handle->images, (handle->image_count + 1) * sizeof(bare_pdfium_image_t));
  if (images == NULL) return BARE_PDFIUM_E_MEMORY;
  handle->images = images;

  FPDF_DOCUMENT source = FPDF_LoadMemDocument(data, (int) len, NULL);
  if (source == NULL) return BARE_PDFIUM_E_XOBJECT;

  double width = 0, height = 0;
  FPDF_XOBJECT xobject = NULL;
  if (FPDF_GetPageSizeByIndex(source, 0, &width, &height) && width > 0 && height > 0) {
    xobject = FPDF_NewXObjectFromPage(handle->doc, source, 0);
  }
  FPDF_CloseDocument(source);
  if (xobject == NULL) return BARE_PDFIUM_E_XOBJECT;

  handle->images[handle->image_count++] = (bare_pdfium_image_t){xobject, width, height};
  return NULL;
}

static js_value_t *
bare_pdfium_load_form(js_env_t *env, js_callback_info_t *info) {
  int err;

  size_t argc = 2;
  js_value_t *argv[2];

  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  bare_pdfium_doc_t *handle = bare_pdfium__handle(env, argv[0]);
  if (!bare_pdfium__usable(env, handle)) return NULL;

  void *data;
  size_t len;
  err = js_get_typedarray_info(env, argv[1], NULL, &data, &len, NULL, NULL);
  assert(err == 0);

  bare_pdfium__lock();
  const char *error = bare_pdfium__load_form(handle, (const uint8_t *) data, len);
  size_t index = handle->image_count - 1;
  bare_pdfium__unlock();

  if (error) {
    bare_pdfium__throw(env, error);
    return NULL;
  }

  js_value_t *result;
  err = js_create_uint32(env, (uint32_t) index, &result);
  assert(err == 0);
  return result;
}

// Flate, for a stream written with PNG's row filters, which PDFium's own save does not apply
static js_value_t *
bare_pdfium_deflate(js_env_t *env, js_callback_info_t *info) {
  int err;

  size_t argc = 1;
  js_value_t *argv[1];

  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  void *data;
  size_t len;
  err = js_get_typedarray_info(env, argv[0], NULL, &data, &len, NULL, NULL);
  assert(err == 0);

  // the best level took seven times as long on an emoji's pixels to save 1.4% of their bytes
  uLongf packed_len = len > INT32_MAX ? 0 : compressBound((uLong) len);
  uint8_t *packed = packed_len ? malloc(packed_len) : NULL;
  if (packed == NULL || compress2(packed, &packed_len, data, (uLong) len, Z_DEFAULT_COMPRESSION) != Z_OK) {
    free(packed);
    bare_pdfium__throw(env, BARE_PDFIUM_E_MEMORY);
    return NULL;
  }

  js_value_t *store, *result;
  void *copy;
  err = js_create_arraybuffer(env, packed_len, &copy, &store);
  assert(err == 0);
  memcpy(copy, packed, packed_len);
  free(packed);
  err = js_create_typedarray(env, js_uint8array, packed_len, store, 0, &result);
  assert(err == 0);
  return result;
}

// The font's bytes stay the caller's: HarfBuzz reads them in place for the length of one call
static hb_font_t *
bare_pdfium__shaping_font(js_env_t *env, js_value_t *bytes, js_value_t *index) {
  int err;

  void *data;
  size_t len;
  err = js_get_typedarray_info(env, bytes, NULL, &data, &len, NULL, NULL);
  assert(err == 0);

  uint32_t face_index;
  err = js_get_value_uint32(env, index, &face_index);
  assert(err == 0);

  if (len > UINT32_MAX) len = 0;

  hb_blob_t *blob = hb_blob_create((const char *) data, (unsigned int) len, HB_MEMORY_MODE_READONLY, NULL, NULL);
  hb_face_t *face = hb_face_create(blob, face_index);
  hb_blob_destroy(blob);
  hb_font_t *font = hb_font_create(face);
  hb_face_destroy(face);
  return font;
}

// No real glyph stacks this many layers; past it the glyph is left out
static const unsigned int BARE_PDFIUM_MAX_LAYERS = 4096;

static void
bare_pdfium__set_number(js_env_t *env, js_value_t *object, const char *name, double number) {
  js_value_t *value;
  int err = js_create_double(env, number, &value);
  assert(err == 0);
  err = js_set_named_property(env, object, name, value);
  assert(err == 0);
}

// { unitsPerEm, glyphs }, a glyph being its id, the UTF-16 index of its text, advance and offset
static js_value_t *
bare_pdfium_shape(js_env_t *env, js_callback_info_t *info) {
  int err;

  size_t argc = 3;
  js_value_t *argv[3];

  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  hb_font_t *font = bare_pdfium__shaping_font(env, argv[0], argv[1]);

  size_t text_len;
  err = js_get_value_string_utf16le(env, argv[2], NULL, 0, &text_len);
  assert(err == 0);
  utf16_t *text = bare_pdfium__utf16(env, argv[2]);

  hb_buffer_t *buffer = hb_buffer_create();
  // a cluster per character, so each glyph names exactly the text it draws
  hb_buffer_set_cluster_level(buffer, HB_BUFFER_CLUSTER_LEVEL_MONOTONE_CHARACTERS);
  hb_buffer_add_utf16(buffer, text, (int) text_len, 0, (int) text_len);
  hb_buffer_set_direction(buffer, HB_DIRECTION_LTR);
  hb_buffer_guess_segment_properties(buffer);
  hb_shape(font, buffer, NULL, 0);

  unsigned int count = 0;
  hb_glyph_info_t *infos = hb_buffer_get_glyph_infos(buffer, &count);
  hb_glyph_position_t *positions = hb_buffer_get_glyph_positions(buffer, &count);

  js_value_t *store, *glyphs;
  int32_t *out;
  err = js_create_arraybuffer(env, (size_t) count * 5 * sizeof(int32_t), (void **) &out, &store);
  assert(err == 0);
  err = js_create_typedarray(env, js_int32array, (size_t) count * 5, store, 0, &glyphs);
  assert(err == 0);

  for (unsigned int i = 0; i < count; i++) {
    out[i * 5 + 0] = (int32_t) infos[i].codepoint;
    out[i * 5 + 1] = (int32_t) infos[i].cluster;
    out[i * 5 + 2] = positions[i].x_advance;
    out[i * 5 + 3] = positions[i].x_offset;
    out[i * 5 + 4] = positions[i].y_offset;
  }

  js_value_t *result;
  err = js_create_object(env, &result);
  assert(err == 0);
  bare_pdfium__set_number(env, result, "unitsPerEm", hb_face_get_upem(hb_font_get_face(font)));
  err = js_set_named_property(env, result, "glyphs", glyphs);
  assert(err == 0);

  hb_buffer_destroy(buffer);
  hb_font_destroy(font);
  free(text);

  return result;
}

// { png, x, y, width, height } for a bitmap strike or { layers } for COLR version 0, else null
static js_value_t *
bare_pdfium_glyph(js_env_t *env, js_callback_info_t *info) {
  int err;

  size_t argc = 4;
  js_value_t *argv[4];

  err = js_get_callback_info(env, info, &argc, argv, NULL, NULL);
  assert(err == 0);

  hb_font_t *font = bare_pdfium__shaping_font(env, argv[0], argv[1]);
  hb_face_t *face = hb_font_get_face(font);

  uint32_t glyph, ppem;
  err = js_get_value_uint32(env, argv[2], &glyph);
  assert(err == 0);
  err = js_get_value_uint32(env, argv[3], &ppem);
  assert(err == 0);

  // the smallest strike of at least this many pixels an em is the one read
  hb_font_set_ppem(font, ppem, ppem);

  js_value_t *result;
  err = js_get_null(env, &result);
  assert(err == 0);

  hb_blob_t *png = hb_ot_color_glyph_reference_png(font, glyph);
  unsigned int png_len = 0;
  const char *png_data = hb_blob_get_data(png, &png_len);
  hb_glyph_extents_t extents;

  unsigned int layer_count = png_len > 0 ? 0 : hb_ot_color_glyph_get_layers(face, glyph, 0, NULL, NULL);

  if (png_len > 0 && hb_font_get_glyph_extents(font, glyph, &extents)) {
    js_value_t *store, *bytes;
    void *copy;
    err = js_create_arraybuffer(env, png_len, &copy, &store);
    assert(err == 0);
    memcpy(copy, png_data, png_len);
    err = js_create_typedarray(env, js_uint8array, png_len, store, 0, &bytes);
    assert(err == 0);

    err = js_create_object(env, &result);
    assert(err == 0);
    err = js_set_named_property(env, result, "png", bytes);
    assert(err == 0);
    bare_pdfium__set_number(env, result, "x", extents.x_bearing);
    bare_pdfium__set_number(env, result, "y", extents.y_bearing + extents.height);
    bare_pdfium__set_number(env, result, "width", extents.width);
    bare_pdfium__set_number(env, result, "height", -extents.height);
  } else if (layer_count > 0 && layer_count <= BARE_PDFIUM_MAX_LAYERS) {
    unsigned int color_count = hb_ot_color_palette_get_colors(face, 0, 0, NULL, NULL);
    hb_ot_color_layer_t *layers = calloc(layer_count, sizeof(hb_ot_color_layer_t));
    hb_color_t *colors = calloc(color_count ? color_count : 1, sizeof(hb_color_t));

    if (layers && colors) {
      hb_ot_color_glyph_get_layers(face, glyph, 0, &layer_count, layers);
      hb_ot_color_palette_get_colors(face, 0, 0, &color_count, colors);

      js_value_t *store, *values;
      double *out;
      err = js_create_arraybuffer(env, (size_t) layer_count * 5 * sizeof(double), (void **) &out, &store);
      assert(err == 0);
      err = js_create_typedarray(env, js_float64array, (size_t) layer_count * 5, store, 0, &values);
      assert(err == 0);

      // a layer is a glyph and its colour, with an alpha below zero to take the colour of the text
      for (unsigned int i = 0; i < layer_count; i++) {
        bool own = layers[i].color_index < color_count;
        hb_color_t color = own ? colors[layers[i].color_index] : 0;
        out[i * 5 + 0] = layers[i].glyph;
        out[i * 5 + 1] = hb_color_get_red(color);
        out[i * 5 + 2] = hb_color_get_green(color);
        out[i * 5 + 3] = hb_color_get_blue(color);
        out[i * 5 + 4] = own ? hb_color_get_alpha(color) : -1;
      }

      err = js_create_object(env, &result);
      assert(err == 0);
      err = js_set_named_property(env, result, "layers", values);
      assert(err == 0);
    }
    free(layers);
    free(colors);
  }

  hb_blob_destroy(png);
  hb_font_destroy(font);

  return result;
}

static js_value_t *
bare_pdfium_exports(js_env_t *env, js_value_t *exports) {
  int err;

#if defined(__wasm__)
  // PDFium is built without exceptions, so a failed allocation must not throw through it
  bare_pdfium__set_new_handler(abort);
#else
  uv_once(&bare_pdfium_exit_once, bare_pdfium__on_exit);
#endif

  bare_pdfium__lock();
  bare_pdfium_envs++;
  bare_pdfium__unlock();

#if !defined(__wasm__)
  err = js_add_teardown_callback(env, bare_pdfium__on_env_teardown, NULL);
  assert(err == 0);
#endif

#define V(name, fn) \
  { \
    js_value_t *val; \
    err = js_create_function(env, name, -1, fn, NULL, &val); \
    assert(err == 0); \
    err = js_set_named_property(env, exports, name, val); \
    assert(err == 0); \
  }

  V("open", bare_pdfium_open)
  V("openFile", bare_pdfium_open_file)
  V("close", bare_pdfium_close)
  V("pageCount", bare_pdfium_page_count)
  V("pageSize", bare_pdfium_page_size)
  V("pageFlags", bare_pdfium_page_flags)
  V("render", bare_pdfium_render)
  V("imageBounds", bare_pdfium_image_bounds)
  V("extractImages", bare_pdfium_extract_images)
  V("extractText", bare_pdfium_extract_text)
  V("extractTextAsync", bare_pdfium_extract_text_async)
  V("renderAsync", bare_pdfium_render_async)
  V("create", bare_pdfium_create)
  V("importPages", bare_pdfium_import_pages)
  V("save", bare_pdfium_save)
  V("rotate", bare_pdfium_rotate)
  V("watermark", bare_pdfium_watermark)
  V("formWidgets", bare_pdfium_form_widgets)
  V("fillForm", bare_pdfium_fill_form)
  V("importPagesAsync", bare_pdfium_import_pages_async)
  V("rotateAsync", bare_pdfium_rotate_async)
  V("watermarkAsync", bare_pdfium_watermark_async)
  V("saveAsync", bare_pdfium_save_async)
  V("formWidgetsAsync", bare_pdfium_form_widgets_async)
  V("fillFormAsync", bare_pdfium_fill_form_async)
  V("newPage", bare_pdfium_new_page)
  V("loadFont", bare_pdfium_load_font)
  V("keepFontsWhole", bare_pdfium_keep_fonts_whole)
  V("glyphWidth", bare_pdfium_glyph_width)
  V("fontMetrics", bare_pdfium_font_metrics)
  V("draw", bare_pdfium_draw)
  V("drawAsync", bare_pdfium_draw_async)
  V("loadImage", bare_pdfium_load_image)
  V("decodePngs", bare_pdfium_decode_pngs)
  V("loadForm", bare_pdfium_load_form)
  V("deflate", bare_pdfium_deflate)
  V("shape", bare_pdfium_shape)
  V("glyph", bare_pdfium_glyph)
  V("deletePages", bare_pdfium_delete_pages)
  V("deletePagesAsync", bare_pdfium_delete_pages_async)
  V("movePages", bare_pdfium_move_pages)
  V("movePagesAsync", bare_pdfium_move_pages_async)
  V("flatten", bare_pdfium_flatten)
  V("flattenAsync", bare_pdfium_flatten_async)
  V("metadata", bare_pdfium_metadata)
  V("pageLabel", bare_pdfium_page_label)
  V("pageRotation", bare_pdfium_page_rotation)
  V("pageBox", bare_pdfium_page_box)
  V("outline", bare_pdfium_outline)
  V("links", bare_pdfium_links)
  V("findText", bare_pdfium_find_text)
  V("textSpans", bare_pdfium_text_spans)
  V("charBoxes", bare_pdfium_char_boxes)
  V("charBoxesAsync", bare_pdfium_char_boxes_async)
#undef V

#define V(name, n) \
  { \
    js_value_t *val; \
    err = js_create_uint32(env, n, &val); \
    assert(err == 0); \
    err = js_set_named_property(env, exports, name, val); \
    assert(err == 0); \
  }

  V("DRAW_TEXT", BARE_PDFIUM_DRAW_TEXT)
  V("DRAW_RECT", BARE_PDFIUM_DRAW_RECT)
  V("DRAW_LINE", BARE_PDFIUM_DRAW_LINE)
  V("DRAW_IMAGE", BARE_PDFIUM_DRAW_IMAGE)
  V("DRAW_LINK", BARE_PDFIUM_DRAW_LINK)
  V("DRAW_FIELDS", BARE_PDFIUM_ITEM_FIELDS)
  V("MATCH_CASE", FPDF_MATCHCASE)
  V("MATCH_WHOLE_WORD", FPDF_MATCHWHOLEWORD)
#undef V

  return exports;
}

BARE_MODULE(bare_pdfium, bare_pdfium_exports)
