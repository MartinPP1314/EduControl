const ExcelJS = require('exceljs');
const PDFDocument = require('pdfkit');

const COLORS = {
  navy: '#0f172a',
  blue: '#1d4ed8',
  slate: '#475569',
  border: '#cbd5e1',
  light: '#eff6ff',
  stripe: '#f8fafc',
  white: '#ffffff'
};

function displayValue(value) {
  if (value === null || value === undefined || value === '') return '—';
  return String(value);
}

function safeFilenamePart(value) {
  return String(value || 'informe')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'informe';
}

function reportFilename(report, extension) {
  const date = new Date().toISOString().slice(0, 10);
  return `educontrol-${safeFilenamePart(report.type)}-${date}.${extension}`;
}

function pageHeader(doc, report, continuation = false) {
  const left = doc.page.margins.left;
  const width = doc.page.width - doc.page.margins.left - doc.page.margins.right;
  let y = doc.page.margins.top;
  doc.rect(left, y, width, 5).fill(COLORS.blue);
  y += 14;
  if (continuation) {
    doc.font('Helvetica-Bold').fontSize(9).fillColor(COLORS.navy)
      .text(report.title, left, y, { width });
    y += 16;
    doc.font('Helvetica').fontSize(8).fillColor(COLORS.slate)
      .text(`Período: ${report.period}`, left, y, { width });
    y += 14;
  } else {
    if (report.establishmentName) {
      doc.font('Helvetica-Bold').fontSize(10).fillColor(COLORS.blue)
        .text(report.establishmentName, left, y, { width });
      y += 18;
    }
    doc.font('Helvetica-Bold').fontSize(19).fillColor(COLORS.navy)
      .text(report.title, left, y, { width });
    y = doc.y + 6;
    doc.font('Helvetica').fontSize(11).fillColor(COLORS.slate)
      .text(report.subject, left, y, { width });
    y = doc.y + 12;

    const metadata = [
      `Fecha del informe: ${report.generatedAt}`,
      `Período consultado: ${report.period}`
    ];
    for (const item of metadata) {
      doc.font('Helvetica').fontSize(9).fillColor(COLORS.slate)
        .text(item, left, y, { width });
      y = doc.y + 3;
    }

    y += 7;
    const gap = 7;
    const cardWidth = (width - gap * 2) / 3;
    const cardHeight = 37;
    report.summary.forEach((item, index) => {
      const row = Math.floor(index / 3);
      const col = index % 3;
      const x = left + col * (cardWidth + gap);
      const cardY = y + row * (cardHeight + gap);
      doc.roundedRect(x, cardY, cardWidth, cardHeight, 5)
        .fillAndStroke(COLORS.light, COLORS.border);
      doc.font('Helvetica').fontSize(7).fillColor(COLORS.slate)
        .text(String(item.label), x + 7, cardY + 6, { width: cardWidth - 14, lineBreak: false });
      doc.font('Helvetica-Bold').fontSize(10).fillColor(COLORS.navy)
        .text(String(item.value), x + 7, cardY + 19, { width: cardWidth - 14, lineBreak: false });
    });
    y += Math.ceil(report.summary.length / 3) * (cardHeight + gap) + 10;
  }
  doc.moveTo(left, y).lineTo(left + width, y).strokeColor(COLORS.border).stroke();
  return y + 10;
}

function columnWeights(columns) {
  return columns.map((column) => {
    if (column.key === 'observation') return 2.4;
    if (column.key === 'student' || column.key === 'course' || column.key === 'teacher') return 1.6;
    if (column.key === 'attendancePercentage') return 1.25;
    return 1;
  });
}

function drawTableHeader(doc, section, dimensions, y) {
  const { left, widths, totalWidth } = dimensions;
  const height = 23;
  doc.rect(left, y, totalWidth, height).fill(COLORS.navy);
  let x = left;
  section.columns.forEach((column, index) => {
    doc.font('Helvetica-Bold').fontSize(dimensions.fontSize).fillColor(COLORS.white)
      .text(column.label, x + 4, y + 6, {
        width: widths[index] - 8,
        height: height - 8,
        lineBreak: false,
        ellipsis: true
      });
    x += widths[index];
  });
  return y + height;
}

function drawSection(doc, report, section, y) {
  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const totalWidth = right - left;
  const weights = columnWeights(section.columns);
  const weightTotal = weights.reduce((sum, item) => sum + item, 0);
  const widths = weights.map((weight) => (totalWidth * weight) / weightTotal);
  const fontSize = section.columns.length > 8 ? 6 : section.columns.length > 5 ? 7 : 8;
  const dimensions = { left, totalWidth, widths, fontSize };
  const bottom = doc.page.height - doc.page.margins.bottom;

  if (y + 46 > bottom) {
    doc.addPage();
    y = pageHeader(doc, report, true);
  }
  doc.font('Helvetica-Bold').fontSize(12).fillColor(COLORS.navy)
    .text(section.title, left, y, { width: totalWidth });
  y = doc.y + 7;
  y = drawTableHeader(doc, section, dimensions, y);

  if (!section.rows.length) {
    doc.font('Helvetica').fontSize(9).fillColor(COLORS.slate)
      .text('No hay registros para los filtros seleccionados.', left + 4, y + 7, { width: totalWidth - 8 });
    return y + 28;
  }

  section.rows.forEach((row, rowIndex) => {
    const values = section.columns.map((column) => displayValue(row[column.key]).slice(0, 160));
    const heights = values.map((value, index) => doc.heightOfString(value, {
      width: widths[index] - 8,
      font: 'Helvetica',
      fontSize,
      lineGap: 1
    }));
    const rowHeight = Math.min(54, Math.max(22, ...heights) + 8);
    if (y + rowHeight > bottom) {
      doc.addPage();
      y = pageHeader(doc, report, true);
      y = drawTableHeader(doc, section, dimensions, y);
    }
    if (rowIndex % 2 === 1) doc.rect(left, y, totalWidth, rowHeight).fill(COLORS.stripe);
    doc.rect(left, y, totalWidth, rowHeight).strokeColor(COLORS.border).stroke();

    let x = left;
    values.forEach((value, index) => {
      doc.save();
      doc.rect(x + 2, y + 2, widths[index] - 4, rowHeight - 4).clip();
      doc.font('Helvetica').fontSize(fontSize).fillColor(COLORS.navy)
        .text(value, x + 4, y + 4, {
          width: widths[index] - 8,
          height: rowHeight - 8,
          lineGap: 1
        });
      doc.restore();
      x += widths[index];
      if (index < widths.length - 1) {
        doc.moveTo(x, y).lineTo(x, y + rowHeight).strokeColor(COLORS.border).stroke();
      }
    });
    y += rowHeight;
  });

  return y + 18;
}

function generatePdf(report) {
  return new Promise((resolve, reject) => {
    const landscape = report.sections.some((section) => section.columns.length > 5);
    const doc = new PDFDocument({
      size: 'A4',
      layout: landscape ? 'landscape' : 'portrait',
      margins: { top: 34, right: 34, bottom: 34, left: 34 },
      compress: true
    });
    const chunks = [];
    doc.on('data', (chunk) => chunks.push(chunk));
    doc.on('error', reject);
    doc.on('end', () => resolve(Buffer.concat(chunks)));

    let y = pageHeader(doc, report);
    for (const section of report.sections) {
      y = drawSection(doc, report, section, y);
    }
    doc.end();
  });
}

async function generateExcel(report) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'EduControl';
  workbook.created = new Date();
  const sheet = workbook.addWorksheet('Informe', {
    views: [{ state: 'frozen', ySplit: 1 }]
  });
  const columnCount = Math.max(1, ...report.sections.map((section) => section.columns.length));
  const mergedRange = `A1:${columnLetter(columnCount)}1`;
  sheet.mergeCells(mergedRange);
  sheet.getCell('A1').value = report.establishmentName || 'EduControl';
  sheet.getCell('A1').font = { bold: true, size: 15, color: { argb: 'FF1D4ED8' } };
  sheet.getCell('A1').alignment = { horizontal: 'left' };
  sheet.mergeCells(`A2:${columnLetter(columnCount)}2`);
  sheet.getCell('A2').value = report.title;
  sheet.getCell('A2').font = { bold: true, size: 13, color: { argb: 'FF0F172A' } };
  sheet.mergeCells(`A3:${columnLetter(columnCount)}3`);
  sheet.getCell('A3').value = report.subject;
  sheet.getCell('A4').value = 'Fecha del informe';
  sheet.getCell('B4').value = report.generatedAt;
  sheet.getCell('A5').value = 'Período consultado';
  sheet.getCell('B5').value = report.period;
  for (const item of report.summary) {
    const row = sheet.addRow([item.label, item.value]);
    row.getCell(1).font = { bold: true, color: { argb: 'FF475569' } };
  }

  let cursor = sheet.rowCount + 2;
  let firstHeaderRow = null;
  let filterAssigned = false;
  for (const section of report.sections) {
    sheet.mergeCells(cursor, 1, cursor, Math.max(1, section.columns.length));
    const sectionTitle = sheet.getCell(cursor, 1);
    sectionTitle.value = section.title;
    sectionTitle.font = { bold: true, size: 12, color: { argb: 'FF0F172A' } };
    cursor += 1;
    const headerRow = cursor;
    if (firstHeaderRow === null) firstHeaderRow = headerRow;
    const header = sheet.getRow(cursor);
    section.columns.forEach((column, index) => {
      header.getCell(index + 1).value = column.label;
      header.getCell(index + 1).font = { bold: true, color: { argb: 'FFFFFFFF' } };
      header.getCell(index + 1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
      header.getCell(index + 1).alignment = { vertical: 'middle', wrapText: true };
    });
    header.height = 24;
    cursor += 1;
    for (const item of section.rows) {
      const row = sheet.getRow(cursor);
      section.columns.forEach((column, index) => {
        row.getCell(index + 1).value = item[column.key] === undefined || item[column.key] === null
          ? ''
          : item[column.key];
        row.getCell(index + 1).alignment = { vertical: 'top', wrapText: true };
      });
      if ((cursor - headerRow) % 2 === 0) {
        for (let index = 1; index <= section.columns.length; index += 1) {
          row.getCell(index).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
        }
      }
      cursor += 1;
    }
    if (section.rows.length && !filterAssigned) {
      sheet.autoFilter = {
        from: { row: headerRow, column: 1 },
        to: { row: cursor - 1, column: section.columns.length }
      };
      filterAssigned = true;
    }
    cursor += 1;
  }

  sheet.views = [{ state: 'frozen', ySplit: firstHeaderRow || 1 }];
  for (let column = 1; column <= columnCount; column += 1) {
    const letter = columnLetter(column);
    let maxLength = 12;
    sheet.getColumn(column).eachCell({ includeEmpty: false }, (cell) => {
      maxLength = Math.max(maxLength, String(cell.value || '').length);
    });
    sheet.getColumn(letter).width = Math.min(46, maxLength + 2);
  }

  return workbook.xlsx.writeBuffer();
}

function columnLetter(column) {
  let letter = '';
  let number = column;
  while (number > 0) {
    const remainder = (number - 1) % 26;
    letter = String.fromCharCode(65 + remainder) + letter;
    number = Math.floor((number - 1) / 26);
  }
  return letter;
}

module.exports = {
  generateExcel,
  generatePdf,
  reportFilename
};
