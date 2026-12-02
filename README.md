# Wonline Scanner

A free document scanner that runs entirely in your browser. Point your phone or laptop camera at a page, and it finds the edges, flattens the perspective, cleans up the paper and files it as a PDF.

**Open it:** https://cycle01.github.io/wonlinescanner/

Nothing is uploaded. There's no account and no server: every photo is processed on your device and kept in your browser's storage.

## What it does

- **Camera scanning** with live edge detection, auto-capture when the page holds still, single or batch mode, and the flash on phones that have one
- **Import** photos from the gallery, by drag-and-drop or by pasting
- **Crop and straighten**: drag the corners or edges (a magnifier shows the detail), or snap back to the detected page
- **Clean-up filters**: Clean, Bright, Gray and B&W, plus brightness and contrast. Shadows and uneven light are evened out.
- **Multi-page documents**: add pages, drag to reorder, rotate, re-crop and delete
- **Export** to PDF (fit to scan, A4 or Letter, with optional margins), JPG or a zip of JPGs, at three quality levels, with an optional watermark
- **ID card layout**: front and back on one page at real card size
- **Text recognition (OCR)** in 20 languages, then copy the text or save it as .txt. Recognised text also becomes searchable on the home screen.
- **Signatures**: draw one, save it for next time, then place and resize it on any page
- **Installable and offline**: add it to your home screen and it works without a connection after the first visit

## Privacy

Photos never leave the device. The only network requests are for the web fonts and, the first time you use text recognition, the [Tesseract.js](https://github.com/naptha/tesseract.js) engine and the language data. Both are then cached for offline use.

Clearing your browser's site data deletes your documents, so export anything you want to keep.

## Running it locally

There's no build step. It's plain HTML, CSS and JavaScript modules, so any static file server works:

```sh
python -m http.server 5179
```

Then open http://localhost:5179. The camera needs either `localhost` or HTTPS.

## How it's put together

| File | What it does |
| --- | --- |
| `js/app.js` | Screens, routing, sheets and every user action |
| `js/detect.js` | Finds the page in a photo using paper masks, hysteresis edges, a convex hull and line fitting along each side |
| `js/warp.js` | Perspective correction (homography plus bilinear sampling) and rotation |
| `js/filters.js` | Paper-colour background estimate, shading removal, tone curves and threshold |
| `js/pdf.js` | A small PDF writer (JPEG pages) and a zip writer, with no dependencies |
| `js/camera.js` | Camera stream, live outline, stability detection for auto-capture |
| `js/crop.js` | The corner editor with magnifier |
| `js/ocr.js` | Loads Tesseract.js on demand |
| `js/db.js` | IndexedDB storage for documents and pages |
| `sw.js` | Offline cache |

## Licence

MIT
