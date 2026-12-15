/* ==========================================================================
   RollBill — Simple Offline Roll Invoice Maker (Vanilla JS)
   Zero frameworks. Zero external libraries. 100% offline.
   ========================================================================== */

'use strict';

(function () {
  const DB_NAME = 'RollBillSimpleDB';
  const DB_VERSION = 1;
  const ROLL_WIDTH_MM = 58;

  function todayISO() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function uid(prefix) {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  }

  function escapeHTML(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function formatMoney(val, sym, dec) {
    const num = Number(val) || 0;
    const d = Number(dec) || 0;
    return `${sym || 'Rs. '}${num.toFixed(d)}`;
  }

  function createDefaultSettings() {
    return {
      key: 'app_settings',
      theme: 'light',
      nextNumber: 1,
      currencySymbol: 'Rs. ',
      currencyDecimals: 2,
      business: {
        name: '',
        phone: '',
        logoBase64: '',
      },
    };
  }

  function createBlankInvoice(settings) {
    const num = `INV-${String(settings.nextNumber || 1).padStart(4, '0')}`;
    return {
      id: uid('inv'),
      number: num,
      date: todayISO(),
      currencySymbol: settings.currencySymbol || 'Rs. ',
      currencyDecimals: settings.currencyDecimals != null ? settings.currencyDecimals : 2,
      business: {
        name: settings.business.name || '',
        phone: settings.business.phone || '',
        logoBase64: settings.business.logoBase64 || '',
      },
      customerName: '',
      items: [
        { id: uid('item'), name: '', rate: '', qty: '' },
      ],
      discountType: 'percent',
      discountValue: '',
      taxRate: '',
      note: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
  }

  function isSafeImageDataUrl(src) {
    return typeof src === 'string' && /^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=\s]+$/i.test(src);
  }

  // ------------------------------------------------------------------------
  // IndexedDB Storage
  // ------------------------------------------------------------------------
  const DB = {
    db: null,
    openPromise: null,
    open() {
      if (this.db) return Promise.resolve(this.db);
      if (this.openPromise) return this.openPromise;
      if (typeof indexedDB === 'undefined') {
        return Promise.reject(new Error('IndexedDB unavailable'));
      }
      this.openPromise = new Promise((resolve, reject) => {
        try {
          const req = indexedDB.open(DB_NAME, DB_VERSION);
          req.onupgradeneeded = (e) => {
            const db = e.target.result;
            if (!db.objectStoreNames.contains('invoices')) {
              db.createObjectStore('invoices', { keyPath: 'id' });
            }
            if (!db.objectStoreNames.contains('settings')) {
              db.createObjectStore('settings', { keyPath: 'key' });
            }
          };
          req.onsuccess = (e) => {
            const db = e.target.result;
            db.onclose = () => {
              this.db = null;
            };
            db.onversionchange = () => {
              db.close();
              this.db = null;
            };
            this.db = db;
            this.openPromise = null;
            resolve(db);
          };
          req.onerror = () => {
            this.openPromise = null;
            reject(req.error);
          };
          req.onblocked = () => {
            this.openPromise = null;
            reject(new Error('IndexedDB blocked'));
          };
        } catch (err) {
          this.openPromise = null;
          reject(err);
        }
      });
      return this.openPromise;
    },
    async tx(storeName, mode, fn) {
      try {
        const db = await this.open();
        return await new Promise((resolve, reject) => {
          const transaction = db.transaction(storeName, mode);
          const store = transaction.objectStore(storeName);
          const req = fn(store);
          if (req && typeof req.onsuccess !== 'undefined') {
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
          } else {
            transaction.oncomplete = () => resolve(undefined);
            transaction.onerror = () => reject(transaction.error);
          }
        });
      } catch {
        return mode === 'readonly' ? [] : undefined;
      }
    },
    async getAll(storeName) {
      const res = await this.tx(storeName, 'readonly', (s) => s.getAll());
      return Array.isArray(res) ? res : [];
    },
    async get(storeName, key) {
      const res = await this.tx(storeName, 'readonly', (s) => s.get(key));
      return Array.isArray(res) ? undefined : res;
    },
    put(storeName, value) {
      return this.tx(storeName, 'readwrite', (s) => s.put(value));
    },
    del(storeName, key) {
      return this.tx(storeName, 'readwrite', (s) => s.delete(key));
    },
  };

  // ------------------------------------------------------------------------
  // App State
  // ------------------------------------------------------------------------
  const state = {
    settings: createDefaultSettings(),
    invoice: null,
    invoices: [],
    measuredHeightMm: 100,
    zoom: '1',
    searchQuery: '',
    swRegistration: null,
    waitingWorker: null,
    deferredInstallPrompt: null,
  };

  // ------------------------------------------------------------------------
  // Calculations
  // ------------------------------------------------------------------------
  function calculateTotals(inv) {
    let subtotal = 0;
    const items = inv.items.map((it) => {
      const rate = Math.max(0, Number(it.rate) || 0);
      const qty = Math.max(0, Number(it.qty) || 0);
      const total = rate * qty;
      subtotal += total;
      return { ...it, rate, qty, total };
    });

    const dVal = Math.max(0, Number(inv.discountValue) || 0);
    let discountAmount = 0;
    if (inv.discountType === 'percent') {
      discountAmount = subtotal * (Math.min(100, dVal) / 100);
    } else {
      discountAmount = Math.min(subtotal, dVal);
    }

    const taxable = Math.max(0, subtotal - discountAmount);
    const taxRate = Math.max(0, Number(inv.taxRate) || 0);
    const taxAmount = taxable * (taxRate / 100);
    const grandTotal = taxable + taxAmount;

    return { items, subtotal, discountAmount, taxRate, taxAmount, grandTotal };
  }

  function showToast(msg) {
    const container = document.getElementById('toast-container');
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    container.appendChild(el);
    setTimeout(() => el.remove(), 2800);
  }

  function askConfirm(title, message) {
    return new Promise((resolve) => {
      const modal = document.getElementById('confirm-modal');
      document.getElementById('confirm-modal-title').textContent = title;
      document.getElementById('confirm-modal-message').textContent = message;
      modal.classList.remove('hidden');

      const okBtn = document.getElementById('btn-confirm-ok');
      const cancelBtn = document.getElementById('btn-confirm-cancel');

      function cleanup(res) {
        modal.classList.add('hidden');
        okBtn.removeEventListener('click', onOk);
        cancelBtn.removeEventListener('click', onCancel);
        resolve(res);
      }
      function onOk() { cleanup(true); }
      function onCancel() { cleanup(false); }

      okBtn.addEventListener('click', onOk);
      cancelBtn.addEventListener('click', onCancel);
    });
  }

  // ------------------------------------------------------------------------
  // Roll Height Measurement & Dynamic @page Rule
  // ------------------------------------------------------------------------
  function getPxPerMm() {
    const ruler = document.getElementById('mm-ruler');
    if (ruler) {
      const rect = ruler.getBoundingClientRect();
      if (rect.height > 20) return rect.height / 100;
    }
    return 96 / 25.4;
  }

  function measureAndInjectPageStyle() {
    const paper = document.getElementById('invoice-paper');
    const styleEl = document.getElementById('dynamic-page-style');
    const dimEl = document.getElementById('preview-dimensions');
    if (!paper || !styleEl) return;

    const pxPerMm = getPxPerMm();
    const heightMm = Math.max(40, Math.ceil((paper.scrollHeight / pxPerMm) * 100) / 100);
    state.measuredHeightMm = heightMm;

    styleEl.textContent = `@page { size: ${ROLL_WIDTH_MM}mm ${heightMm}mm; margin: 0; }`;
    if (dimEl) {
      dimEl.textContent = `${ROLL_WIDTH_MM} mm × ${heightMm.toFixed(0)} mm`;
    }
    applyPreviewZoom();
  }

  function applyPreviewZoom() {
    const wrapper = document.getElementById('roll-scale-wrapper');
    const viewport = document.getElementById('roll-viewport');
    const paper = document.getElementById('invoice-paper');
    if (!wrapper || !viewport || !paper) return;

    let scale = 1;
    if (state.zoom === 'fit') {
      const availW = Math.max(180, viewport.clientWidth - 48);
      const paperW = paper.offsetWidth || 220;
      scale = Math.min(2.2, Math.max(0.6, availW / paperW));
    } else {
      scale = Number(state.zoom) || 1;
    }
    wrapper.style.transform = `scale(${scale})`;
  }

  // ------------------------------------------------------------------------
  // Render Live Receipt & Form Summary
  // ------------------------------------------------------------------------
  function updateTotalsSummaryUI(calc) {
    const sym = state.invoice.currencySymbol;
    const dec = state.invoice.currencyDecimals;
    document.getElementById('form-subtotal').textContent = formatMoney(calc.subtotal, sym, dec);
    document.getElementById('form-discount').textContent = `-${formatMoney(calc.discountAmount, sym, dec)}`;
    const taxRow = document.getElementById('form-tax-row');
    if (calc.taxAmount > 0) {
      taxRow.classList.remove('hidden');
      document.getElementById('form-tax').textContent = formatMoney(calc.taxAmount, sym, dec);
    } else {
      taxRow.classList.add('hidden');
    }
    document.getElementById('form-grand-total').textContent = formatMoney(calc.grandTotal, sym, dec);
  }

  function renderReceiptPreview() {
    const inv = state.invoice;
    const calc = calculateTotals(inv);
    updateTotalsSummaryUI(calc);

    const paper = document.getElementById('invoice-paper');
    if (!paper) return;

    const sym = inv.currencySymbol;
    const dec = inv.currencyDecimals;

    let html = `<div class="inv-header">`;
    if (isSafeImageDataUrl(inv.business.logoBase64)) {
      html += `<img class="inv-logo-img" src="${escapeHTML(inv.business.logoBase64)}" alt="Business Logo" />`;
    }
    if (inv.business.name) {
      html += `<div class="inv-biz-name">${escapeHTML(inv.business.name)}</div>`;
    }
    if (inv.business.phone) {
      html += `<div class="inv-biz-phone">${escapeHTML(inv.business.phone)}</div>`;
    }
    if (!inv.business.logoBase64 && !inv.business.name && !inv.business.phone) {
      html += `<div class="inv-biz-name">INVOICE</div>`;
    }
    html += `</div>`;

    html += `<hr class="inv-divider" />`;

    html += `<div class="inv-meta">`;
    html += `<div class="inv-kv-row"><span><strong>${escapeHTML(inv.number || 'INVOICE')}</strong></span><span>${escapeHTML(inv.date)}</span></div>`;
    if (inv.customerName) {
      html += `<div class="inv-kv-row"><span>Customer:</span><span>${escapeHTML(inv.customerName)}</span></div>`;
    }
    html += `</div>`;

    html += `<hr class="inv-divider" />`;

    html += `<div class="inv-items-list">`;
    calc.items.forEach((item, idx) => {
      const label = item.name || `Item ${idx + 1}`;
      html += `<div class="inv-item-block">`;
      html += `<div class="inv-item-desc">${escapeHTML(label)}</div>`;
      html += `<div class="inv-item-calc-row">`;
      html += `<span>${item.qty} × ${formatMoney(item.rate, sym, dec)}</span>`;
      html += `<span class="inv-item-total">${formatMoney(item.total, sym, dec)}</span>`;
      html += `</div>`;
      html += `</div>`;
    });
    html += `</div>`;

    html += `<hr class="inv-divider" />`;

    html += `<div class="inv-totals-block">`;
    html += `<div class="inv-kv-row"><span>Subtotal</span><span>${formatMoney(calc.subtotal, sym, dec)}</span></div>`;
    if (calc.discountAmount > 0) {
      const dLabel = inv.discountType === 'percent' ? `Discount (${inv.discountValue}%)` : 'Discount';
      html += `<div class="inv-kv-row"><span>${dLabel}</span><span>-${formatMoney(calc.discountAmount, sym, dec)}</span></div>`;
    }
    if (calc.taxAmount > 0) {
      html += `<div class="inv-kv-row"><span>Tax (${calc.taxRate}%)</span><span>${formatMoney(calc.taxAmount, sym, dec)}</span></div>`;
    }
    html += `<div class="inv-grand-row"><span>TOTAL</span><span>${formatMoney(calc.grandTotal, sym, dec)}</span></div>`;
    html += `</div>`;

    if (inv.note) {
      html += `<div class="inv-note">${escapeHTML(inv.note)}</div>`;
    }

    paper.innerHTML = html;
    requestAnimationFrame(measureAndInjectPageStyle);
  }

  // ------------------------------------------------------------------------
  // High-DPI Receipt Canvas Generator & Image Download (PNG)
  // ------------------------------------------------------------------------
  async function renderReceiptToCanvas(dpi = 300) {
    const inv = state.invoice;
    const calc = calculateTotals(inv);
    const pxPerMm = dpi / 25.4;

    const cw = Math.round(ROLL_WIDTH_MM * pxPerMm);
    const padX = 3.5 * pxPerMm;
    const padTop = 4 * pxPerMm;
    const padBottom = 6 * pxPerMm;
    const contentW = cw - padX * 2;

    const baseFontPx = (8 / 72) * dpi;
    const lineH = baseFontPx * 1.35;
    const fontCss = '"Courier New", Courier, monospace';
    const fRegular = `${baseFontPx}px ${fontCss}`;
    const fBold = `700 ${baseFontPx}px ${fontCss}`;
    const fSmall = `${baseFontPx * 0.9}px ${fontCss}`;
    const fTitle = `700 ${baseFontPx * 1.25}px ${fontCss}`;

    const loadImg = (src) =>
      new Promise((resolve) => {
        if (!src) return resolve(null);
        const im = new Image();
        im.onload = () => resolve(im);
        im.onerror = () => resolve(null);
        im.src = src;
      });

    const logoImg = await loadImg(inv.business.logoBase64);

    const mCanvas = document.createElement('canvas');
    mCanvas.width = cw;
    mCanvas.height = 100;
    const mCtx = mCanvas.getContext('2d');
    if (!mCtx) throw new Error('Canvas 2D context unavailable');

    function wrapText(ctx, text, maxW, font) {
      ctx.font = font;
      const lines = [];
      for (const raw of String(text || '').split('\n')) {
        const words = raw.split(/\s+/);
        let cur = '';
        for (const w of words) {
          const test = cur ? `${cur} ${w}` : w;
          if (ctx.measureText(test).width <= maxW) {
            cur = test;
          } else {
            if (cur) lines.push(cur);
            if (ctx.measureText(w).width <= maxW) {
              cur = w;
            } else {
              let chunk = '';
              for (const ch of w) {
                if (ctx.measureText(chunk + ch).width <= maxW) {
                  chunk += ch;
                } else {
                  if (chunk) lines.push(chunk);
                  chunk = ch;
                }
              }
              cur = chunk;
            }
          }
        }
        lines.push(cur);
      }
      return lines;
    }

    function paint(ctx, doDraw) {
      let y = padTop;
      const sym = inv.currencySymbol;
      const dec = inv.currencyDecimals;

      const drawText = (text, font, align) => {
        const lines = wrapText(ctx, text, contentW, font);
        if (doDraw) {
          ctx.font = font;
          ctx.fillStyle = '#000000';
          ctx.textBaseline = 'top';
          ctx.textAlign = align;
        }
        const x = align === 'center' ? cw / 2 : align === 'right' ? cw - padX : padX;
        for (const ln of lines) {
          if (doDraw) ctx.fillText(ln, x, y);
          y += lineH;
        }
      };

      const drawKV = (left, right, font) => {
        if (doDraw) {
          ctx.font = font;
          ctx.fillStyle = '#000000';
          ctx.textBaseline = 'top';
          ctx.textAlign = 'left';
          ctx.fillText(left, padX, y);
          ctx.textAlign = 'right';
          ctx.fillText(right, cw - padX, y);
        }
        y += lineH;
      };

      const drawRule = (dotted) => {
        y += lineH * 0.35;
        if (doDraw) {
          ctx.save();
          ctx.strokeStyle = '#000000';
          ctx.lineWidth = Math.max(1, pxPerMm * 0.25);
          ctx.setLineDash(dotted ? [pxPerMm * 0.5, pxPerMm * 0.8] : [pxPerMm * 1.5, pxPerMm * 1.0]);
          ctx.beginPath();
          ctx.moveTo(padX, y);
          ctx.lineTo(cw - padX, y);
          ctx.stroke();
          ctx.restore();
        }
        y += lineH * 0.45;
      };

      // Logo + Business
      const hasLogo = logoImg && logoImg.width > 0 && logoImg.height > 0;
      if (hasLogo) {
        const maxW = contentW * 0.72;
        const maxH = 20 * pxPerMm;
        const s = Math.min(maxW / logoImg.width, maxH / logoImg.height, 1);
        const lw = logoImg.width * s;
        const lh = logoImg.height * s;
        if (doDraw) ctx.drawImage(logoImg, (cw - lw) / 2, y, lw, lh);
        y += lh + lineH * 0.35;
      }

      if (inv.business.name) drawText(inv.business.name, fTitle, 'center');
      if (inv.business.phone) drawText(inv.business.phone, fSmall, 'center');
      if (!hasLogo && !inv.business.name && !inv.business.phone) {
        drawText('INVOICE', fTitle, 'center');
      }

      drawRule(false);

      drawKV(inv.number || 'INVOICE', inv.date || '', fBold);
      if (inv.customerName) drawKV('Customer:', inv.customerName, fSmall);

      drawRule(false);

      calc.items.forEach((item, idx) => {
        if (idx > 0) drawRule(true);
        drawText(item.name || `Item ${idx + 1}`, fBold, 'left');
        drawKV(`${item.qty} × ${formatMoney(item.rate, sym, dec)}`, formatMoney(item.total, sym, dec), fRegular);
      });

      drawRule(false);

      drawKV('Subtotal', formatMoney(calc.subtotal, sym, dec), fRegular);
      if (calc.discountAmount > 0) {
        const dLabel = inv.discountType === 'percent' ? `Discount (${inv.discountValue}%)` : 'Discount';
        drawKV(dLabel, `-${formatMoney(calc.discountAmount, sym, dec)}`, fRegular);
      }
      if (calc.taxAmount > 0) {
        drawKV(`Tax (${inv.taxRate}%)`, formatMoney(calc.taxAmount, sym, dec), fRegular);
      }

      y += lineH * 0.2;
      if (doDraw) {
        ctx.save();
        ctx.strokeStyle = '#000000';
        ctx.lineWidth = Math.max(1.5, pxPerMm * 0.3);
        ctx.beginPath();
        ctx.moveTo(padX, y);
        ctx.lineTo(cw - padX, y);
        ctx.stroke();
        ctx.restore();
      }
      y += lineH * 0.25;

      drawKV('TOTAL', formatMoney(calc.grandTotal, sym, dec), fTitle);

      if (inv.note) {
        y += lineH * 0.35;
        drawText(inv.note, fBold, 'center');
      }

      return y + padBottom;
    }

    const totalH = Math.ceil(paint(mCtx, false));
    const outCanvas = document.createElement('canvas');
    outCanvas.width = cw;
    outCanvas.height = totalH;
    const ctx = outCanvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, cw, totalH);
    paint(ctx, true);

    return outCanvas;
  }

  async function autoSaveInvoice() {
    const inv = state.invoice;
    inv.updatedAt = Date.now();
    await persistBusinessDefaults();
    await DB.put('invoices', inv);

    const idx = state.invoices.findIndex((x) => x.id === inv.id);
    if (idx >= 0) {
      state.invoices[idx] = JSON.parse(JSON.stringify(inv));
    } else {
      state.invoices.push(JSON.parse(JSON.stringify(inv)));
      const expected = `INV-${String(state.settings.nextNumber).padStart(4, '0')}`;
      if (inv.number === expected) {
        state.settings.nextNumber += 1;
        await DB.put('settings', state.settings);
      }
    }
  }

  async function handleDownloadImage() {
    try {
      await autoSaveInvoice();
      const canvas = await renderReceiptToCanvas(300);
      const safeName = (state.invoice.number || 'invoice').replace(/[^a-zA-Z0-9_-]/g, '_');
      const triggerDownload = (href) => {
        const a = document.createElement('a');
        a.href = href;
        a.download = `${safeName}.png`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        showToast(`Saved & downloaded ${safeName}.png`);
      };
      if (typeof canvas.toBlob === 'function') {
        canvas.toBlob((blob) => {
          if (!blob) {
            triggerDownload(canvas.toDataURL('image/png'));
            return;
          }
          const url = URL.createObjectURL(blob);
          triggerDownload(url);
          setTimeout(() => URL.revokeObjectURL(url), 5000);
        }, 'image/png');
      } else {
        triggerDownload(canvas.toDataURL('image/png'));
      }
    } catch {
      showToast('Unable to export invoice image');
    }
  }

  // ------------------------------------------------------------------------
  // Form Rendering & Sync
  // ------------------------------------------------------------------------
  function renderItemsEditor() {
    const list = document.getElementById('line-items-list');
    const sym = state.invoice.currencySymbol;
    const dec = state.invoice.currencyDecimals;

    list.innerHTML = state.invoice.items
      .map((item, idx) => {
        const lineTotal = (Math.max(0, Number(item.rate) || 0)) * (Math.max(0, Number(item.qty) || 0));
        const rateVal = item.rate === '' || item.rate == null ? '' : item.rate;
        const qtyVal = item.qty === '' || item.qty == null ? '' : item.qty;
        return `
        <div class="simple-item-row" data-idx="${idx}">
          <input type="text" data-field="name" data-idx="${idx}" value="${escapeHTML(item.name)}" placeholder="Item name" aria-label="Item name" />
          <input type="number" data-field="rate" data-idx="${idx}" value="${rateVal}" min="0" step="0.01" placeholder="Rate" aria-label="Rate" />
          <input type="number" data-field="qty" data-idx="${idx}" value="${qtyVal}" min="0" step="0.01" placeholder="Qty" aria-label="Quantity" />
          <span class="item-row-total" data-row-total="${idx}">${formatMoney(lineTotal, sym, dec)}</span>
          <button type="button" class="item-del-btn" data-del-idx="${idx}" title="Remove item" aria-label="Remove item">&times;</button>
        </div>`;
      })
      .join('');
  }

  function syncFormFromState() {
    const inv = state.invoice;

    const logoBox = document.getElementById('logo-thumb-box');
    if (logoBox) {
      logoBox.innerHTML = isSafeImageDataUrl(inv.business.logoBase64)
        ? `<img src="${escapeHTML(inv.business.logoBase64)}" alt="Logo">`
        : '<span class="muted-text">Logo</span>';
    }

    document.getElementById('biz-name').value = inv.business.name || '';
    document.getElementById('biz-phone').value = inv.business.phone || '';
    document.getElementById('inv-number').value = inv.number || '';
    document.getElementById('inv-date').value = inv.date || todayISO();
    document.getElementById('cust-name').value = inv.customerName || '';

    const curKey = `${inv.currencySymbol}|${inv.currencyDecimals}`;
    const curSel = document.getElementById('inv-currency');
    if (Array.from(curSel.options).some((o) => o.value === curKey)) {
      curSel.value = curKey;
    }

    document.getElementById('inv-discount-type').value = inv.discountType || 'percent';
    document.getElementById('inv-discount-value').value =
      inv.discountValue === '' || inv.discountValue == null || Number(inv.discountValue) === 0
        ? ''
        : inv.discountValue;
    document.getElementById('inv-tax-rate').value =
      inv.taxRate === '' || inv.taxRate == null || Number(inv.taxRate) === 0
        ? ''
        : inv.taxRate;
    document.getElementById('inv-note').value = inv.note || '';

    renderItemsEditor();
    renderReceiptPreview();
  }

  // ------------------------------------------------------------------------
  // Saved Invoices View
  // ------------------------------------------------------------------------
  function renderInvoicesList() {
    const tbody = document.getElementById('invoices-table-body');
    const empty = document.getElementById('invoices-empty');
    const q = state.searchQuery.trim().toLowerCase();

    const filtered = state.invoices
      .slice()
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .filter((inv) => {
        if (!q) return true;
        return `${inv.number} ${inv.customerName || ''}`.toLowerCase().includes(q);
      });

    if (filtered.length === 0) {
      tbody.innerHTML = '';
      empty.classList.remove('hidden');
      return;
    }
    empty.classList.add('hidden');

    tbody.innerHTML = filtered
      .map((inv) => {
        const calc = calculateTotals(inv);
        return `
        <tr>
          <td><strong>${escapeHTML(inv.number)}</strong></td>
          <td>${escapeHTML(inv.date)}</td>
          <td>${escapeHTML(inv.customerName || 'Walk-in Customer')}</td>
          <td class="num-col">${inv.items.length}</td>
          <td class="num-col">${formatMoney(calc.grandTotal, inv.currencySymbol, inv.currencyDecimals)}</td>
          <td class="actions-col">
            <button type="button" class="btn btn-ghost btn-sm" data-inv-act="open" data-id="${inv.id}">Open</button>
            <button type="button" class="btn btn-ghost btn-sm" data-inv-act="del" data-id="${inv.id}">Delete</button>
          </td>
        </tr>`;
      })
      .join('');
  }

  function setMobilePreviewMode(show) {
    const ws = document.getElementById('editor-workspace');
    const toggleBtn = document.getElementById('btn-toggle-preview');
    if (!ws || !toggleBtn) return;
    ws.classList.toggle('mobile-show-preview', show);
    toggleBtn.textContent = show ? 'Hide Preview' : 'Preview';
    if (show) requestAnimationFrame(measureAndInjectPageStyle);
  }

  function switchView(viewName) {
    document.querySelectorAll('.nav-link').forEach((el) => {
      el.classList.toggle('active', el.dataset.view === viewName);
    });
    document.querySelectorAll('.view-section').forEach((sec) => {
      sec.classList.toggle('active', sec.id === `view-${viewName}`);
    });
    const bottomBar = document.getElementById('bottom-action-bar');
    const previewBtn = document.getElementById('btn-toggle-preview');
    const dlBtn = document.getElementById('btn-download-image');
    if (bottomBar) bottomBar.classList.toggle('is-invoices-view', viewName !== 'editor');
    if (previewBtn) previewBtn.classList.toggle('hidden', viewName !== 'editor');
    if (dlBtn) dlBtn.classList.toggle('hidden', viewName !== 'editor');

    if (viewName === 'invoices') renderInvoicesList();
    if (viewName === 'editor') requestAnimationFrame(measureAndInjectPageStyle);
  }

  // ------------------------------------------------------------------------
  // Persistence & PWA
  // ------------------------------------------------------------------------
  async function persistBusinessDefaults() {
    state.settings.business = { ...state.invoice.business };
    state.settings.currencySymbol = state.invoice.currencySymbol;
    state.settings.currencyDecimals = state.invoice.currencyDecimals;
    await DB.put('settings', state.settings);
  }

  function startNewInvoice() {
    state.invoice = createBlankInvoice(state.settings);
    syncFormFromState();
    setMobilePreviewMode(false);
    switchView('editor');
    showToast(`Started ${state.invoice.number}`);
  }

  function addNewItemRow() {
    state.invoice.items.push({ id: uid('item'), name: '', rate: '', qty: '' });
    renderItemsEditor();
    renderReceiptPreview();
    setMobilePreviewMode(false);
    const list = document.getElementById('line-items-list');
    const inputs = list.querySelectorAll('input[data-field="name"]');
    if (inputs.length) inputs[inputs.length - 1].focus();
  }

  function applyTheme(theme) {
    const isDark = theme === 'dark';
    document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
    document.getElementById('theme-icon-sun').classList.toggle('hidden', !isDark);
    document.getElementById('theme-icon-moon').classList.toggle('hidden', isDark);
  }

  function updateOnlineBanner() {
    const banner = document.getElementById('offline-banner');
    if (banner) banner.classList.toggle('hidden', navigator.onLine);
  }

  function setupPWA() {
    updateOnlineBanner();
    window.addEventListener('online', updateOnlineBanner);
    window.addEventListener('offline', updateOnlineBanner);

    const installBtn = document.getElementById('btn-install-pwa');
    const isStandalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      ('standalone' in window.navigator && window.navigator.standalone === true);
    const isIOS = /iphone|ipad|ipod/.test(window.navigator.userAgent.toLowerCase());

    if (!isStandalone) {
      if (isIOS) installBtn.classList.remove('hidden');
      window.addEventListener('beforeinstallprompt', (e) => {
        e.preventDefault();
        state.deferredInstallPrompt = e;
        installBtn.classList.remove('hidden');
      });
    }

    window.addEventListener('appinstalled', () => {
      state.deferredInstallPrompt = null;
      installBtn.classList.add('hidden');
      showToast('RollBill installed');
    });

    installBtn.addEventListener('click', async () => {
      if (state.deferredInstallPrompt) {
        await state.deferredInstallPrompt.prompt();
        const choice = await state.deferredInstallPrompt.userChoice;
        if (choice.outcome === 'accepted') {
          state.deferredInstallPrompt = null;
          installBtn.classList.add('hidden');
        }
      } else if (isIOS) {
        document.getElementById('ios-install-modal').classList.remove('hidden');
      }
    });

    document.getElementById('btn-close-ios-modal').addEventListener('click', () => {
      document.getElementById('ios-install-modal').classList.add('hidden');
    });

    if (window.isSecureContext && 'serviceWorker' in navigator) {
      navigator.serviceWorker
        .register('/sw.js')
        .then((reg) => {
          state.swRegistration = reg;
          if (reg.waiting) {
            state.waitingWorker = reg.waiting;
            document.getElementById('update-banner').classList.remove('hidden');
          }
          reg.addEventListener('updatefound', () => {
            const newWorker = reg.installing;
            if (!newWorker) return;
            newWorker.addEventListener('statechange', () => {
              if (newWorker.state === 'installed' && navigator.serviceWorker.controller) {
                state.waitingWorker = newWorker;
                document.getElementById('update-banner').classList.remove('hidden');
              }
            });
          });
        })
        .catch(() => {});

      let refreshing = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!refreshing) {
          refreshing = true;
          window.location.reload();
        }
      });
    }

    document.getElementById('btn-apply-update').addEventListener('click', () => {
      if (state.waitingWorker) {
        state.waitingWorker.postMessage({ type: 'SKIP_WAITING' });
      }
    });
    document.getElementById('btn-dismiss-update').addEventListener('click', () => {
      document.getElementById('update-banner').classList.add('hidden');
    });
  }

  // ------------------------------------------------------------------------
  // Events
  // ------------------------------------------------------------------------
  function bindEvents() {
    document.querySelectorAll('.nav-link').forEach((btn) => {
      btn.addEventListener('click', () => switchView(btn.dataset.view));
    });

    document.getElementById('btn-theme-toggle').addEventListener('click', async () => {
      state.settings.theme = state.settings.theme === 'dark' ? 'light' : 'dark';
      applyTheme(state.settings.theme);
      await DB.put('settings', state.settings).catch(() => {});
    });

    // Bottom nav bar (New Invoice, Preview, Download Image)
    document.getElementById('btn-bottom-new-invoice').addEventListener('click', startNewInvoice);
    document.getElementById('btn-download-image').addEventListener('click', handleDownloadImage);
    document.getElementById('btn-toggle-preview').addEventListener('click', () => {
      const ws = document.getElementById('editor-workspace');
      setMobilePreviewMode(!ws.classList.contains('mobile-show-preview'));
    });
    document.getElementById('btn-add-item').addEventListener('click', addNewItemRow);

    // Logo upload
    document.getElementById('biz-logo-input').addEventListener('change', (e) => {
      const input = e.currentTarget;
      if (!(input instanceof HTMLInputElement)) return;
      const file = input.files && input.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = async () => {
        const res = String(reader.result || '');
        if (!isSafeImageDataUrl(res)) {
          showToast('Unsupported image format');
          return;
        }
        state.invoice.business.logoBase64 = res;
        await persistBusinessDefaults();
        syncFormFromState();
      };
      reader.onerror = () => showToast('Could not read image file');
      reader.readAsDataURL(file);
      input.value = '';
    });

    document.getElementById('btn-clear-logo').addEventListener('click', async () => {
      state.invoice.business.logoBase64 = '';
      await persistBusinessDefaults();
      syncFormFromState();
    });

    // Business fields (auto-remembered)
    document.getElementById('biz-name').addEventListener('input', (e) => {
      state.invoice.business.name = e.target.value;
      persistBusinessDefaults().catch(() => {});
      renderReceiptPreview();
    });
    document.getElementById('biz-phone').addEventListener('input', (e) => {
      state.invoice.business.phone = e.target.value;
      persistBusinessDefaults().catch(() => {});
      renderReceiptPreview();
    });

    // Invoice info
    document.getElementById('inv-number').addEventListener('input', (e) => {
      state.invoice.number = e.target.value;
      renderReceiptPreview();
    });
    document.getElementById('inv-date').addEventListener('change', (e) => {
      state.invoice.date = e.target.value;
      renderReceiptPreview();
    });
    document.getElementById('cust-name').addEventListener('input', (e) => {
      state.invoice.customerName = e.target.value;
      renderReceiptPreview();
    });
    document.getElementById('inv-currency').addEventListener('change', (e) => {
      const [sym, dec] = e.target.value.split('|');
      state.invoice.currencySymbol = sym;
      state.invoice.currencyDecimals = Number(dec);
      persistBusinessDefaults().catch(() => {});
      renderItemsEditor();
      renderReceiptPreview();
    });

    // Items input & delete
    const itemsList = document.getElementById('line-items-list');
    itemsList.addEventListener('input', (e) => {
      if (!(e.target instanceof HTMLInputElement)) return;
      const idx = Number(e.target.dataset.idx);
      const field = e.target.dataset.field;
      const item = state.invoice.items[idx];
      if (!item || !field) return;

      if (field === 'name') item.name = e.target.value;
      else if (field === 'rate') item.rate = e.target.value === '' ? '' : Number(e.target.value);
      else if (field === 'qty') item.qty = e.target.value === '' ? '' : Number(e.target.value);

      const totalEl = itemsList.querySelector(`[data-row-total="${idx}"]`);
      if (totalEl) {
        const lineTotal = (Math.max(0, Number(item.rate) || 0)) * (Math.max(0, Number(item.qty) || 0));
        totalEl.textContent = formatMoney(lineTotal, state.invoice.currencySymbol, state.invoice.currencyDecimals);
      }
      renderReceiptPreview();
    });

    itemsList.addEventListener('click', (e) => {
      if (!(e.target instanceof Element)) return;
      const delBtn = e.target.closest('[data-del-idx]');
      if (!delBtn) return;
      const idx = Number(delBtn.dataset.delIdx);
      if (state.invoice.items.length <= 1) {
        state.invoice.items[0] = { id: uid('item'), name: '', rate: '', qty: '' };
      } else {
        state.invoice.items.splice(idx, 1);
      }
      renderItemsEditor();
      renderReceiptPreview();
    });

    // Discount, Tax & Note
    document.getElementById('inv-discount-type').addEventListener('change', (e) => {
      state.invoice.discountType = e.target.value;
      renderReceiptPreview();
    });
    document.getElementById('inv-discount-value').addEventListener('input', (e) => {
      state.invoice.discountValue = e.target.value === '' ? '' : Number(e.target.value);
      renderReceiptPreview();
    });
    document.getElementById('inv-tax-rate').addEventListener('input', (e) => {
      state.invoice.taxRate = e.target.value === '' ? '' : Number(e.target.value);
      renderReceiptPreview();
    });
    document.getElementById('inv-note').addEventListener('input', (e) => {
      state.invoice.note = e.target.value;
      renderReceiptPreview();
    });

    // Zoom
    const zoomSel = document.getElementById('preview-zoom');
    zoomSel.addEventListener('change', (e) => {
      state.zoom = e.target.value;
      applyPreviewZoom();
    });
    document.getElementById('btn-zoom-in').addEventListener('click', () => {
      const cur = state.zoom === 'fit' ? 1 : Number(state.zoom) || 1;
      const next = Math.min(2, Number((cur + 0.25).toFixed(2)));
      state.zoom = String(next);
      if (!Array.from(zoomSel.options).some((o) => o.value === state.zoom)) {
        zoomSel.add(new Option(`${Math.round(next * 100)}%`, state.zoom));
      }
      zoomSel.value = state.zoom;
      applyPreviewZoom();
    });
    document.getElementById('btn-zoom-out').addEventListener('click', () => {
      const cur = state.zoom === 'fit' ? 1 : Number(state.zoom) || 1;
      const next = Math.max(0.6, Number((cur - 0.25).toFixed(2)));
      state.zoom = String(next);
      if (!Array.from(zoomSel.options).some((o) => o.value === state.zoom)) {
        zoomSel.add(new Option(`${Math.round(next * 100)}%`, state.zoom));
      }
      zoomSel.value = state.zoom;
      applyPreviewZoom();
    });

    // Saved invoices list
    document.getElementById('btn-empty-new-inv').addEventListener('click', startNewInvoice);
    document.getElementById('inv-search').addEventListener('input', (e) => {
      state.searchQuery = e.target.value;
      renderInvoicesList();
    });

    document.getElementById('invoices-table-body').addEventListener('click', async (e) => {
      if (!(e.target instanceof Element)) return;
      const btn = e.target.closest('[data-inv-act]');
      if (!btn) return;
      const inv = state.invoices.find((x) => x.id === btn.dataset.id);
      if (!inv) return;

      if (btn.dataset.invAct === 'open') {
        state.invoice = JSON.parse(JSON.stringify(inv));
        syncFormFromState();
        setMobilePreviewMode(false);
        switchView('editor');
      } else if (btn.dataset.invAct === 'del') {
        const ok = await askConfirm('Delete Invoice', `Delete invoice ${inv.number}?`);
        if (!ok) return;
        await DB.del('invoices', inv.id);
        state.invoices = state.invoices.filter((x) => x.id !== inv.id);
        renderInvoicesList();
        showToast(`Deleted ${inv.number}`);
      }
    });
  }

  // ------------------------------------------------------------------------
  // Init
  // ------------------------------------------------------------------------
  async function init() {
    try {
      await DB.open();
      const savedSettings = await DB.get('settings', 'app_settings');
      if (savedSettings) {
        state.settings = savedSettings;
      } else {
        state.settings = createDefaultSettings();
        await DB.put('settings', state.settings);
      }
      state.invoices = await DB.getAll('invoices');
    } catch {
      state.settings = createDefaultSettings();
      state.invoices = [];
    }

    state.invoice = createBlankInvoice(state.settings);

    applyTheme(state.settings.theme || 'light');
    bindEvents();
    setupPWA();
    syncFormFromState();

    const paper = document.getElementById('invoice-paper');
    if (paper && typeof ResizeObserver !== 'undefined') {
      let rafId = 0;
      const ro = new ResizeObserver(() => {
        if (rafId) cancelAnimationFrame(rafId);
        rafId = requestAnimationFrame(() => {
          rafId = 0;
          measureAndInjectPageStyle();
        });
      });
      ro.observe(paper);
    }
    window.addEventListener('resize', applyPreviewZoom);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
