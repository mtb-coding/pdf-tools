# PDF Tools

Merge, split, sign and edit PDFs in the browser. Files are processed on your device and are never uploaded. The app is a static site on GitHub Pages and works offline after the first visit.

Live: https://mtb-coding.github.io/pdf-tools/

## Tools

Organize, Split, Text, Annotate, Sign and Compress are tabs. The other tools, including Header & footer and Info & bookmarks, are in the More menu at the end of the tab row.

- **Organize.** Open one or more PDFs. New files are added to the grid. Each page has a checkbox and, when more than one file is open, a tag for its source. Check pages across files, drag them into order, and use Export checked to save those pages as one PDF. Save exports every page. You can also type ranges such as `1-3, 5, 8-10` to check pages. Undo reverses page changes.
- **Split.** Export the selected pages as one PDF, or split into one file per page, every N pages, or ranges such as `1-3, 5, 8-10`. Several files download as a zip.
- **Images to PDF.** Add JPG or PNG images as pages. Page size can match the image, A4 or Letter, with a margin and orientation. iPhone HEIC photos work in Safari. Other browsers need them saved as JPG first.
- **PDF to images.** Render all or selected pages to PNG or JPG at 1x, 2x or 3x. Several images download as a zip.
- **Numbers.** Add page numbers at one of six positions, in the formats `1`, `1 of 9`, `Page 1` or `Page 1 of 9`, with a start number, size and an option to skip the first page.
- **Watermark.** Add text with a size, opacity, angle and color to all pages or the selected pages. Numbers and Watermark can use Helvetica or DejaVu Sans.
- **Text.** Tap a page to add a text box, then type in it. You can edit, move and resize the box, and set the font, bold, italic, size, color, alignment and an optional white background. Helvetica, Times and Courier are built in. DejaVu Sans can show accented letters and symbols such as ✓. Emoji are not supported. Italic is not available for DejaVu Sans. Boxes stay editable until you apply them. Switching tools asks you to apply or discard unapplied work.
- **Annotate.** Highlight, draw freehand, and add boxes, ovals, lines, arrows and sticky notes, with a color and stroke width. Marks can be moved, resized and deleted until you apply them. Undo removes the last unapplied mark. Applied marks are drawn into the page content.
- **Sign.** Draw a signature or pick an image of one. Drag to move and resize, then apply. Use the Text tool for a name or date. Switching tools asks you to apply or discard unapplied work. A dot on Save means the document has unsaved changes.
- **Forms.** Fill text, checkbox, dropdown and radio fields. Flatten makes the answers part of the page so they can't be changed.
- **Compress.** Re-encode photos and scans inside the PDF as JPEG at Small, Balanced or High quality. The size before and after is shown. Images are replaced only when the result is at least 10% smaller.
- **Redact.** Drag on a page to mark an area, or search for text to mark every match. Redact turns each marked page into an image with the marks filled in black, so the text, images and form fields underneath are removed from the file.
- **Crop & size.** Drag on a page to choose the area to keep, then crop this page, all pages or the checked pages. Change the page size to Letter, A4, Legal or a custom size in inches, either scaling the content to fit or keeping its scale centered.
- **Flatten.** Draw form fields and annotations from other apps into the page so they can't be edited. Links keep working.
- **Header & footer.** Add text to the left, center or right of the top and bottom of each page. The tokens `{page}`, `{total}`, `{date}` and `{file}` are replaced on every page. The first page can be skipped, and the text can go on all or only the checked pages.
- **Info & bookmarks.** Edit the title, author, subject and keywords, and build a nested outline of clickable bookmarks, each linked to a page. They are written when you save, export or print. The info and bookmarks of the first PDF you open are filled in, and bookmarks follow their pages when pages are reordered.
- **Print.** The print button sends every page in the grid, with applied edits, to the browser's print dialog. On iPhone and iPad it opens the share sheet instead.

Numbers, watermarks, text, signatures and form answers are applied to the working document right away, so the grid shows the result and Undo can remove it.

## Limits

- Compress handles 8-bit RGB and grayscale images stored as JPEG or uncompressed Flate data. CMYK, indexed, JPEG 2000, JBIG2 and predictor-encoded images are left as they are. Transparency masks are kept.
- Sticky notes use Helvetica and switch to DejaVu Sans when a note contains characters Helvetica cannot draw.
- Annotations are drawn into the page, not added as PDF comment objects, so other apps can't edit them as comments.
- Redacted pages become images at 150 dpi, so their text can no longer be selected or searched and their links stop working. Find cannot see text in scanned pages.
- Cropping hides the rest of the page without deleting it. Use Redact to remove content.
- Flatten leaves annotations that have no saved appearance as they are.

- Locked PDFs are decrypted with qpdf (WebAssembly) after the password is entered, so text, links and forms are kept. If qpdf can't load, for example offline before its first use, the pages open as images rendered by pdf.js.
- OCR (Tesseract, English only) adds an invisible text layer to scanned pages. It is slow on phones. Its files (about 7 MB) and qpdf (1.4 MB) are loaded on first use and then cached by the service worker in a cache that survives releases.
- Numbers, watermarks, headers and footers use Helvetica or DejaVu Sans. Helvetica covers Western European characters, and DejaVu Sans adds symbols such as ✓. DejaVu Sans here does not include Cyrillic, Greek or CJK letters, so those become `?`.
- Text boxes can use Helvetica, Times, Courier or DejaVu Sans. DejaVu Sans covers Western European letters, accented characters and symbols such as ✓. Characters the chosen font cannot draw become `?`. Emoji are not supported.
- Merging files keeps form fields fillable. Fields with the same name in two files share a value.

## Development

There is no build step. Serve the folder with any static server and open `index.html`.

```sh
npm test   # node --test tests/*.test.mjs
```

- `src/core.mjs` has the logic that needs no DOM: range parsing, page-number labels, image fitting, text wrapping and alignment, coordinate mapping for rotated pages, the page list operations, and dirty-flag helpers.
- `src/pdfops.mjs` builds PDFs with pdf-lib and runs in both the browser and node.
- `tests/pdf.test.mjs` builds PDFs with the vendored pdf-lib, applies edits, and reads the results back with pdf.js.
- When shell files change, bump `CACHE` in `sw.js`.

## Third-party code

These libraries are vendored in `vendor/` with their license files:

- [pdf-lib](https://github.com/Hopding/pdf-lib) 1.17.1, MIT
- [pdf.js](https://github.com/mozilla/pdf.js) (pdfjs-dist 6.5.438, legacy build), Apache-2.0. The standard fonts and decoders in `vendor/pdfjs/` carry their own licenses next to them.
- [fflate](https://github.com/101arrowz/fflate) 0.8.3, MIT
- [@pdf-lib/fontkit](https://github.com/Hopding/pdf-lib/tree/master/apps/web/src/assets/fontkit) 1.1.1, MIT, in `vendor/fontkit/`
- [DejaVu Sans](https://dejavu-fonts.github.io/) (subset, Regular and Bold), Bitstream Vera license, in `vendor/fonts/`
- [Tesseract.js](https://github.com/naptha/tesseract.js) 7.0.0 and tesseract.js-core 7.0.0 (LSTM builds only), Apache-2.0, in `vendor/tesseract/`
- English `eng.traineddata` (4.0.0_best_int) from [@tesseract.js-data/eng](https://github.com/naptha/tessdata) 1.0.0, MIT package of the Apache-2.0 tessdata_best model, in `vendor/tesseract/lang/`
- [qpdf](https://github.com/qpdf/qpdf) 12.2.0, Apache-2.0, built to WebAssembly by [@neslinesli93/qpdf-wasm](https://github.com/neslinesli93/qpdf-wasm) 0.3.1 (ISC) with zlib and libjpeg-turbo, in `vendor/qpdf/` (see NOTICE.md)
