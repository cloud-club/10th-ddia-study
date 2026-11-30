/* Mermaid runs in an opaque-origin iframe. Only inert SVG images leave it. */
'use strict';

window.addEventListener('message', async event => {
 const expectedOrigin = new URL(window.location.href).origin;
 if (event.source !== window.parent || window.parent === window || event.origin !== expectedOrigin) return;
 if (event.data?.type !== 'ddia-mermaid-render' || !Array.isArray(event.data.sources)) return;
 const reply = (index, svg = null) => window.parent.postMessage({type:'ddia-mermaid-result', index, svg}, expectedOrigin);
 const renderer = window.mermaid;
 if (renderer) renderer.initialize({
  startOnLoad:false,
  securityLevel:'strict',
  htmlLabels:false,
  suppressErrorRendering:true,
  theme:'neutral',
  maxTextSize:50000,
  themeVariables:{fontFamily:'system-ui, Apple SD Gothic Neo, sans-serif'},
 });
 for (const [index, source] of event.data.sources.entries()) {
  // Configuration belongs to the viewer, not to contributor Markdown.
  if (!renderer || typeof source !== 'string' || source.length > 50000 || /^---[ \t]*(?:\r?\n|$)/.test(source.trimStart()) || /%%\s*\{/.test(source)) {
   reply(index);
   continue;
  }
  try {
   const {svg} = await renderer.render(`ddia-diagram-${index}`, source);
   // Mermaid's inline SVG uses width="100%". Give the image intrinsic
   // dimensions from the viewBox instead of the browser's 300px fallback.
   const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
   const image = doc.documentElement;
   const viewBox = image.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number);
   if (image.localName !== 'svg' || !viewBox || viewBox.length !== 4 ||
       !viewBox.every(Number.isFinite) || viewBox[2] <= 0 || viewBox[3] <= 0) {
    reply(index);
    continue;
   }
   image.setAttribute('width', String(Math.ceil(viewBox[2])));
   image.setAttribute('height', String(Math.ceil(viewBox[3])));
   reply(index, new XMLSerializer().serializeToString(image));
  } catch {
   reply(index);
  }
 }
}, {once:true});
