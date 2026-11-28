// Polyfill browser globals required by pdfjs-dist / pdf-parse in headless Node.js
if (typeof (globalThis as any).DOMMatrix === 'undefined') {
  (globalThis as any).DOMMatrix = class DOMMatrix {};
}
if (typeof (globalThis as any).ImageData === 'undefined') {
  (globalThis as any).ImageData = class ImageData {};
}
if (typeof (globalThis as any).Path2D === 'undefined') {
  (globalThis as any).Path2D = class Path2D {};
}

import defaultApp from '../src/app.js';

// Export Express application as default for Vercel Serverless Function
export default defaultApp;
