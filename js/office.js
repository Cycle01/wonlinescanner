// Word, Excel and PowerPoint files, written by hand: an Office file is a zip of XML parts.
import { buildZip } from './pdf.js';

const enc = new TextEncoder();
const HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const NS = {
  ct: 'http://schemas.openxmlformats.org/package/2006/content-types',
  pr: 'http://schemas.openxmlformats.org/package/2006/relationships',
  r: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  w: 'http://schemas.openxmlformats.org/wordprocessingml/2006/main',
  s: 'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
  p: 'http://schemas.openxmlformats.org/presentationml/2006/main',
  a: 'http://schemas.openxmlformats.org/drawingml/2006/main',
};
const REL = (t) => `http://schemas.openxmlformats.org/officeDocument/2006/relationships/${t}`;
const MAIN = 'application/vnd.openxmlformats-officedocument.';

/** Escape for XML text, dropping characters XML 1.0 forbids. */
const x = (s) => String(s)
  .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function types(defaults, overrides) {
  return HEAD + `<Types xmlns="${NS.ct}">` +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    defaults.map(([e, t]) => `<Default Extension="${e}" ContentType="${t}"/>`).join('') +
    overrides.map(([p, t]) => `<Override PartName="${p}" ContentType="${t}"/>`).join('') +
    '<Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>' +
    `<Override PartName="/docProps/app.xml" ContentType="${MAIN}extended-properties+xml"/>` +
    '</Types>';
}

const rels = (list) => HEAD + `<Relationships xmlns="${NS.pr}">` +
  list.map(([id, type, target]) => `<Relationship Id="${id}" Type="${type}" Target="${target}"/>`).join('') + '</Relationships>';

const rootRels = (main) => rels([
  ['rId1', REL('officeDocument'), main],
  ['rId2', 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties', 'docProps/core.xml'],
  ['rId3', REL('extended-properties'), 'docProps/app.xml'],
]);

function props(title) {
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  return [
    ['docProps/core.xml', HEAD + '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ' +
      'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" ' +
      'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">' +
      `<dc:title>${x(title)}</dc:title><dc:creator>Wonline Scanner</dc:creator>` +
      `<dcterms:created xsi:type="dcterms:W3CDTF">${now}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${now}</dcterms:modified>` +
      '</cp:coreProperties>'],
    ['docProps/app.xml', HEAD + '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">' +
      '<Application>Wonline Scanner</Application></Properties>'],
  ];
}

const pack = (parts, type) => {
  const zip = buildZip(parts.map(([name, data]) => ({ name, data: typeof data === 'string' ? enc.encode(data) : data })));
  return new Blob([zip], { type });
};

// ---------------------------------------------------------------- Word

/** pages: string[] (one per scanned page). Paragraphs split on blank lines. */
export function buildDocx(pages, { title = 'Scan' } = {}) {
  const para = (lines) => `<w:p><w:r>${lines.map((l, i) => (i ? '<w:br/>' : '') + `<w:t xml:space="preserve">${x(l)}</w:t>`).join('')}</w:r></w:p>`;
  const body = pages.map((text, i) => {
    const paras = String(text || '').split(/\n\s*\n/).map((p) => p.split('\n').map((l) => l.replace(/\s+$/, ''))).filter((p) => p.join('').trim());
    const xml = paras.length ? paras.map(para).join('') : '<w:p/>';
    return (i ? '<w:p><w:r><w:br w:type="page"/></w:r></w:p>' : '') + xml;
  }).join('');
  const doc = HEAD + `<w:document xmlns:w="${NS.w}" xmlns:r="${NS.r}"><w:body>${body}` +
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1418" w:right="1418" w:bottom="1418" w:left="1418" w:header="709" w:footer="709" w:gutter="0"/></w:sectPr>' +
    '</w:body></w:document>';
  const styles = HEAD + `<w:styles xmlns:w="${NS.w}">` +
    '<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-GB"/></w:rPr></w:rPrDefault>' +
    '<w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>' +
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>' +
    '</w:styles>';
  return pack([
    ['[Content_Types].xml', types([], [
      ['/word/document.xml', `${MAIN}wordprocessingml.document.main+xml`],
      ['/word/styles.xml', `${MAIN}wordprocessingml.styles+xml`],
    ])],
    ['_rels/.rels', rootRels('word/document.xml')],
    ['word/document.xml', doc],
    ['word/styles.xml', styles],
    ['word/_rels/document.xml.rels', rels([['rId1', REL('styles'), 'styles.xml']])],
    ...props(title),
  ], 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
}

// ---------------------------------------------------------------- Excel

const colName = (i) => { let s = ''; for (i++; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s; return s; };
const NUMBER = /^[-+]?(\d{1,3}([ ,. ]\d{3})*|\d+)([.,]\d+)?$/;

function cellValue(v) {
  const t = String(v).trim();
  // leading zeros (IDs, phone numbers, postcodes) stay text
  if (NUMBER.test(t) && !/^[-+]?0\d/.test(t) && t.replace(/[^\d]/g, '').length <= 15) {
    // "1,234.50" / "1.234,50" / "1234,5" -> a number Excel can add up
    const lastSep = Math.max(t.lastIndexOf('.'), t.lastIndexOf(','));
    const decimals = lastSep > -1 && t.length - lastSep - 1 !== 3 ? t.length - lastSep - 1 : 0;
    const digits = t.replace(/[^\d-+]/g, '');
    const n = decimals ? Number(digits.slice(0, -decimals) + '.' + digits.slice(-decimals)) : Number(digits);
    if (Number.isFinite(n)) return { n };
  }
  return { s: t };
}

/** sheets: [{ name, rows: string[][] }] */
export function buildXlsx(sheets, { title = 'Scan' } = {}) {
  const used = new Set();
  const names = sheets.map((sh, i) => {
    let n = String(sh.name || `Sheet ${i + 1}`).replace(/[\[\]:*?/\\]/g, ' ').slice(0, 31).trim() || `Sheet ${i + 1}`;
    while (used.has(n.toLowerCase())) n = n.slice(0, 28) + ' ' + (i + 1);
    used.add(n.toLowerCase());
    return n;
  });
  const sheetXml = (rows) => {
    const widths = [];
    rows.forEach((r) => r.forEach((c, j) => { widths[j] = Math.max(widths[j] || 8, Math.min(60, String(c).length + 2)); }));
    const cols = widths.length ? `<cols>${widths.map((w, j) => `<col min="${j + 1}" max="${j + 1}" width="${w}" customWidth="1"/>`).join('')}</cols>` : '';
    const data = rows.map((r, i) => `<row r="${i + 1}">${r.map((c, j) => {
      if (String(c).trim() === '') return '';
      const ref = colName(j) + (i + 1);
      const v = cellValue(c);
      return v.n !== undefined ? `<c r="${ref}"><v>${v.n}</v></c>` : `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${x(v.s)}</t></is></c>`;
    }).join('')}</row>`).join('');
    return HEAD + `<worksheet xmlns="${NS.s}" xmlns:r="${NS.r}">${cols}<sheetData>${data}</sheetData></worksheet>`;
  };
  const styles = HEAD + `<styleSheet xmlns="${NS.s}">` +
    '<fonts count="1"><font><sz val="11"/><name val="Calibri"/><family val="2"/></font></fonts>' +
    '<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
    '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
    '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
    '<cellXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/></cellXfs>' +
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';
  const workbook = HEAD + `<workbook xmlns="${NS.s}" xmlns:r="${NS.r}"><sheets>` +
    names.map((n, i) => `<sheet name="${x(n)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') + '</sheets></workbook>';
  return pack([
    ['[Content_Types].xml', types([], [
      ['/xl/workbook.xml', `${MAIN}spreadsheetml.sheet.main+xml`],
      ['/xl/styles.xml', `${MAIN}spreadsheetml.styles+xml`],
      ...sheets.map((_, i) => [`/xl/worksheets/sheet${i + 1}.xml`, `${MAIN}spreadsheetml.worksheet+xml`]),
    ])],
    ['_rels/.rels', rootRels('xl/workbook.xml')],
    ['xl/workbook.xml', workbook],
    ['xl/_rels/workbook.xml.rels', rels([
      ...sheets.map((_, i) => [`rId${i + 1}`, REL('worksheet'), `worksheets/sheet${i + 1}.xml`]),
      [`rId${sheets.length + 1}`, REL('styles'), 'styles.xml'],
    ])],
    ['xl/styles.xml', styles],
    ...sheets.map((sh, i) => [`xl/worksheets/sheet${i + 1}.xml`, sheetXml(sh.rows)]),
    ...props(title),
  ], 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
}

/**
 * Turn OCR words into table rows: words on one line split into cells at wide gaps,
 * and cells line up into columns by where they start.
 * words: [{ text, x0, y0, x1, y1, line }] in pixels; line = a key shared by one text line.
 */
export function wordsToRows(words, pageWidth) {
  const lines = new Map();
  for (const w of words) {
    if (!w.text.trim()) continue;
    if (!lines.has(w.line)) lines.set(w.line, []);
    lines.get(w.line).push(w);
  }
  const rows = [...lines.values()].map((ws) => {
    ws.sort((a, b) => a.x0 - b.x0);
    const h = ws.reduce((s, w) => s + (w.y1 - w.y0), 0) / ws.length;
    const cells = [];
    for (const w of ws) {
      const last = cells[cells.length - 1];
      if (last && w.x0 - last.x1 < Math.max(h * 1.25, pageWidth * 0.018)) { last.text += ' ' + w.text; last.x1 = w.x1; }
      else cells.push({ text: w.text, x0: w.x0, x1: w.x1 });
    }
    return { y: Math.min(...ws.map((w) => w.y0)), cells };
  }).sort((a, b) => a.y - b.y);

  // column anchors: cluster the left edges of all cells
  const tol = pageWidth * 0.035;
  const anchors = [];
  for (const c of rows.flatMap((r) => r.cells).sort((a, b) => a.x0 - b.x0)) {
    const a = anchors[anchors.length - 1];
    if (a && c.x0 - a.max <= tol) { a.max = c.x0; a.sum += c.x0; a.n++; }
    else anchors.push({ max: c.x0, sum: c.x0, n: 1 });
  }
  const xs = anchors.map((a) => a.sum / a.n);
  return rows.map((r) => {
    const out = [];
    for (const c of r.cells) {
      let j = 0, bd = Infinity;
      xs.forEach((ax, k) => { const d = Math.abs(ax - c.x0); if (d < bd) { bd = d; j = k; } });
      while (out[j] !== undefined && j < xs.length) j++;
      out[j] = c.text;
    }
    for (let k = 0; k < out.length; k++) if (out[k] === undefined) out[k] = '';
    return out;
  });
}

// ---------------------------------------------------------------- PowerPoint

const EMU = 914400; // per inch

const THEME = HEAD + `<a:theme xmlns:a="${NS.a}" name="Wonline"><a:themeElements>` +
  '<a:clrScheme name="Wonline"><a:dk1><a:srgbClr val="161511"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>' +
  '<a:dk2><a:srgbClr val="4C4941"/></a:dk2><a:lt2><a:srgbClr val="F2EFE8"/></a:lt2>' +
  '<a:accent1><a:srgbClr val="E5461C"/></a:accent1><a:accent2><a:srgbClr val="1F3FBF"/></a:accent2><a:accent3><a:srgbClr val="8A8579"/></a:accent3>' +
  '<a:accent4><a:srgbClr val="E6D6A8"/></a:accent4><a:accent5><a:srgbClr val="2E7D5B"/></a:accent5><a:accent6><a:srgbClr val="B3261E"/></a:accent6>' +
  '<a:hlink><a:srgbClr val="1F3FBF"/></a:hlink><a:folHlink><a:srgbClr val="6B4FA0"/></a:folHlink></a:clrScheme>' +
  '<a:fontScheme name="Wonline"><a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>' +
  '<a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>' +
  '<a:fmtScheme name="Wonline"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst>' +
  '<a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>' +
  '<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>' +
  '<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>' +
  '</a:themeElements><a:objectDefaults/><a:extraClrSchemeLst/></a:theme>';

const GROUP = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>' +
  '<p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
const PNS = `xmlns:a="${NS.a}" xmlns:r="${NS.r}" xmlns:p="${NS.p}"`;

/** images: [{ jpeg: Uint8Array, w, h }] — one slide each, sized to the first page's shape. */
export function buildPptx(images, { title = 'Scan' } = {}) {
  const first = images[0];
  const land = first.w >= first.h;
  // long side 13.333 in (a 16:9 slide's width), short side follows the page
  const long = Math.round(13.333 * EMU);
  let cx = land ? long : Math.round(long * first.w / first.h);
  let cy = land ? Math.round(long * first.h / first.w) : long;
  cx = Math.max(914400, Math.min(51206400, cx));
  cy = Math.max(914400, Math.min(51206400, cy));

  const slides = images.map((im, i) => {
    const s = Math.min(cx / im.w, cy / im.h);
    const w = Math.round(im.w * s), h = Math.round(im.h * s);
    return HEAD + `<p:sld ${PNS}><p:cSld><p:spTree>${GROUP}` +
      `<p:pic><p:nvPicPr><p:cNvPr id="2" name="Page ${i + 1}"/><p:cNvPicPr><a:picLocks noChangeAspect="1"/></p:cNvPicPr><p:nvPr/></p:nvPicPr>` +
      '<p:blipFill><a:blip r:embed="rId2"/><a:stretch><a:fillRect/></a:stretch></p:blipFill>' +
      `<p:spPr><a:xfrm><a:off x="${Math.round((cx - w) / 2)}" y="${Math.round((cy - h) / 2)}"/><a:ext cx="${w}" cy="${h}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr></p:pic>` +
      '</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>';
  });
  const n = images.length;
  const presentation = HEAD + `<p:presentation ${PNS} saveSubsetFonts="1">` +
    '<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>' +
    `<p:sldIdLst>${images.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`).join('')}</p:sldIdLst>` +
    `<p:sldSz cx="${cx}" cy="${cy}"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`;
  const master = HEAD + `<p:sldMaster ${PNS}><p:cSld><p:bg><p:bgRef idx="1001"><a:schemeClr val="bg1"/></p:bgRef></p:bg><p:spTree>${GROUP}</p:spTree></p:cSld>` +
    '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>' +
    '<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>' +
    '<p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>';
  const layout = HEAD + `<p:sldLayout ${PNS} type="blank" preserve="1"><p:cSld name="Blank"><p:spTree>${GROUP}</p:spTree></p:cSld>` +
    '<p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>';
  const P = `${MAIN}presentationml.`;

  return pack([
    ['[Content_Types].xml', types([['jpeg', 'image/jpeg']], [
      ['/ppt/presentation.xml', `${P}presentation.main+xml`],
      ['/ppt/slideMasters/slideMaster1.xml', `${P}slideMaster+xml`],
      ['/ppt/slideLayouts/slideLayout1.xml', `${P}slideLayout+xml`],
      ['/ppt/theme/theme1.xml', `${MAIN}theme+xml`],
      ['/ppt/presProps.xml', `${P}presProps+xml`],
      ['/ppt/viewProps.xml', `${P}viewProps+xml`],
      ['/ppt/tableStyles.xml', `${P}tableStyles+xml`],
      ...images.map((_, i) => [`/ppt/slides/slide${i + 1}.xml`, `${P}slide+xml`]),
    ])],
    ['_rels/.rels', rootRels('ppt/presentation.xml')],
    ['ppt/presentation.xml', presentation],
    ['ppt/_rels/presentation.xml.rels', rels([
      ['rId1', REL('slideMaster'), 'slideMasters/slideMaster1.xml'],
      ...images.map((_, i) => [`rId${i + 2}`, REL('slide'), `slides/slide${i + 1}.xml`]),
      [`rId${n + 2}`, REL('theme'), 'theme/theme1.xml'],
      [`rId${n + 3}`, REL('presProps'), 'presProps.xml'],
      [`rId${n + 4}`, REL('viewProps'), 'viewProps.xml'],
      [`rId${n + 5}`, REL('tableStyles'), 'tableStyles.xml'],
    ])],
    ['ppt/slideMasters/slideMaster1.xml', master],
    ['ppt/slideMasters/_rels/slideMaster1.xml.rels', rels([
      ['rId1', REL('slideLayout'), '../slideLayouts/slideLayout1.xml'],
      ['rId2', REL('theme'), '../theme/theme1.xml'],
    ])],
    ['ppt/slideLayouts/slideLayout1.xml', layout],
    ['ppt/slideLayouts/_rels/slideLayout1.xml.rels', rels([['rId1', REL('slideMaster'), '../slideMasters/slideMaster1.xml']])],
    ['ppt/theme/theme1.xml', THEME],
    ['ppt/presProps.xml', HEAD + `<p:presentationPr ${PNS}/>`],
    ['ppt/viewProps.xml', HEAD + `<p:viewPr ${PNS}><p:normalViewPr><p:restoredLeft sz="15620"/><p:restoredTop sz="94660"/></p:normalViewPr><p:gridSpacing cx="76200" cy="76200"/></p:viewPr>`],
    ['ppt/tableStyles.xml', HEAD + `<a:tblStyleLst xmlns:a="${NS.a}" def="{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}"/>`],
    ...slides.flatMap((xml, i) => [
      [`ppt/slides/slide${i + 1}.xml`, xml],
      [`ppt/slides/_rels/slide${i + 1}.xml.rels`, rels([
        ['rId1', REL('slideLayout'), '../slideLayouts/slideLayout1.xml'],
        ['rId2', REL('image'), `../media/image${i + 1}.jpeg`],
      ])],
      [`ppt/media/image${i + 1}.jpeg`, images[i].jpeg],
    ]),
    ...props(title),
  ], 'application/vnd.openxmlformats-officedocument.presentationml.presentation');
}
