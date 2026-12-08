#!/usr/bin/env bash
export LSAN_OPTIONS=suppressions=test/leaks.txt
for f in test.js test/compose.js test/fonts.js test/hardening.js test/markdown.js; do
  if bare "$f" > /tmp/probe.out 2>&1; then echo "PROBE OK $f"; else echo "PROBE LEAK $f"; grep -E 'SUMMARY|leak of' /tmp/probe.out; fi
done
for i in $(seq 0 19); do
  if FONTS_ONLY=$i bare test/fonts.js > /tmp/probe.out 2>&1; then echo "PROBE OK fonts#$i $(grep -m1 '^# ' /tmp/probe.out)"; else echo "PROBE LEAK fonts#$i $(grep -m1 '^# ' /tmp/probe.out)"; grep -E 'SUMMARY|leak of' /tmp/probe.out; fi
done
