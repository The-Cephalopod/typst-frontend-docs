'use strict';

// Add a full-render oracle around the actual production path. The reference
// never changes the transport base; performance tests do not use this hook.
function rewriteWorker(source) {
  if (!source.includes('async function renderIncrementalSvg(')) throw new Error('Native SVG verification must run the production renderer.');
  return source + `
    const productionRenderIncrementalSvg = renderIncrementalSvg;
    renderIncrementalSvg = async (engine, preview, session, diagnostics, args) => {
      const started = performance.now();
      const beforeBytes = preview.svgDeltaBytes;
      const result = await productionRenderIncrementalSvg(engine, preview, session, diagnostics, args);
      const nativeMs = performance.now() - started;
      if (preview.svgDisabled || !preview.svgCache) throw new Error('Native SVG verification encountered a fallback.');
      const fullStart = performance.now();
      const svg = await session.renderSvg({});
      const fullMs = performance.now() - fullStart;
      const fullParts = splitSvgPages(svg);
      if (!fullParts) throw new Error('Full reference did not split into pages.');
      return { ...result, __fullReference: fullParts,
        __nativeProfile: { nativeMs, fullMs, fullBytes: svg.length, diffBytes: preview.svgDeltaBytes - beforeBytes } };
    };
  `;
}
module.exports = { rewriteWorker };
