# Wonline Scanner

A free document scanner that runs entirely in your browser. Point your phone or laptop camera at a page, and it finds the edges, flattens the perspective, cleans up the paper and files it as a PDF.

**Open it:** https://cycle01.github.io/wonlinescanner/

Nothing is uploaded. There's no account and no server: every photo is processed on your device and kept in your browser's storage.

It's free and open source under the [MIT licence](LICENSE): use it, read it, change it, or host your own copy.

It looks like a darkroom bench: your scans sit on a contact sheet with frame numbers, the newest one is ringed in grease pencil, and the pages themselves stay paper-white.

## What it does

**Scan**

- **Camera scanning** with live edge detection, auto-capture when the page holds still, single or batch mode, and the flash on phones that have one
- **Scan modes**: Document, Book (one spread becomes two pages, split at the spine), ID card (front, then back, on one page), Whiteboard (glare out, marker bold) and Slides & screens (straight, sharp, vivid)
- **Crop and straighten**: drag the corners or edges (a magnifier shows the detail), or snap back to the detected page
- **Clean-up filters**: Clean, Bright, Gray, B&W, Board and Vivid, plus brightness and contrast, and a switch that lifts coloured pen and highlighter off the page
- **ID photos** at passport and visa sizes (35 × 45 mm, 2 × 2 in, 33 × 48 mm, 50 × 70 mm), with an optional plain background, as one photo, a 4 × 6 in print or an A4 sheet

**Import**

- **Photos** from the gallery, by drag-and-drop or by pasting
- **PDF files** become editable documents, text included. Password-protected PDFs ask for the password.

**Convert**

- **PDF** (fit to scan, A4 or Letter, optional margins, optional password), **JPG** or a zip of JPGs, and a **long image** with every page in one strip
- **Word**, **Excel** and **PowerPoint**: the text is read off the pages and laid out as paragraphs, table cells or one slide per page

**Edit**

- **Multi-page documents**: add pages, drag to reorder, rotate, re-crop, delete, select several to export, extract or delete
- **Merge** documents, **extract** pages into a new one
- **Signatures**: draw one, save it for next time, then place and resize it on any page
- **Watermark**, **timestamp** (the date on every page, in the corner you pick), **eraser** (brush away smudges and notes) and **remove ink marks**
- **Text recognition (OCR)** in 20 languages, then copy it, save it as .txt or translate it. Recognised text also becomes searchable on the home screen.
- **Installable and offline**: add it to your home screen and it works without a connection after the first visit

## Privacy

Photos never leave the device. The app downloads a few libraries the first time a feature needs them, then caches them for offline use:

- [Tesseract.js](https://github.com/naptha/tesseract.js) and its language data, for text recognition
- [pdf.js](https://github.com/mozilla/pdf.js), for opening PDF files
- [MediaPipe](https://github.com/google-ai-edge/mediapipe)'s selfie segmenter, for the ID photo background

Translation uses the browser's own on-device translator where there is one. Where there isn't, the text is copied to your clipboard and Google Translate opens for you to paste it in; the text is never put in a link.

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
| `js/filters.js` | Paper-colour background estimate, shading removal, tone curves, threshold, ink removal and the eraser fill |
| `js/process.js` | The page pipeline: flatten, split book spreads, rotate, filter, erase, overlays |
| `js/pdf.js` | A small PDF writer (JPEG pages, optional AES encryption) and a zip writer, with no dependencies |
| `js/crypt.js` | The PDF password handler: AES-128, with the MD5 and RC4 steps its key derivation needs |
| `js/pdfin.js` | Opens PDF files with pdf.js, page images and text positions |
| `js/office.js` | Writes .docx, .xlsx and .pptx files |
| `js/idphoto.js` | ID photo sizes, background separation and print sheets |
| `js/camera.js` | Camera stream, live outline, stability detection for auto-capture |
| `js/crop.js` | The corner editor with magnifier |
| `js/ocr.js` | Loads Tesseract.js on demand |
| `js/db.js` | IndexedDB storage for documents and pages |
| `sw.js` | Offline cache |

## Contributing

Bug reports, ideas and pull requests are welcome.

- **Found a bug or have an idea?** [Open an issue](https://github.com/Cycle01/wonlinescanner/issues). For a scanning problem, say which browser and phone you used, and attach a photo of the page if you can share it.
- **Want to change something?** Fork the repo, run it locally (see above), and open a pull request that explains what changed and why.
- **A few house rules:** keep it free of build steps and servers, and never send a user's photos or text anywhere. New libraries should load only when a feature first needs them, and must be added to `RUNTIME_HOSTS` in `sw.js` so they work offline.
- **Changing an app file?** Bump `VERSION` in `sw.js`, so installed copies pick up the update, and list any new module in its `SHELL`.

## Hosting your own copy

Fork the repo, then turn on GitHub Pages for it (Settings → Pages → deploy from the `main` branch, root folder). Any other static host works too: upload the folder as it is.

## Licence

[MIT](LICENSE). Use it, copy it, change it and share it, for free or commercially; just keep the licence notice with the code.

The libraries it downloads on demand (Tesseract.js, pdf.js, MediaPipe) are Apache-2.0, and the fonts (Newsreader, Hanken Grotesk) are under the SIL Open Font License, served by Google Fonts.
