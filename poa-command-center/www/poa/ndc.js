/* POA-WRT Krones Network Documentation Center (NDC) Line Parser
 * Pure-JS zero-dependency offline parser for .xlsx (OOXML ZIP) and .csv/.tsv exports.
 * Supports English and German Krones NDC templates with dynamic header & metadata detection.
 */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.PoaNdc = factory();
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const TECH_RE = /\b(service\s*[-]?\s*tech(?:nician|niker)?|technician|techniker|inbetriebnahme|inbetriebnehmer|commissioning|field\s*service|service\s*[-]?\s*(?:pc|laptop)|maintenance\s*pc|wartungs\s*[-]?\s*pc|programmierger[aä]t)\b/i;

  function validOctet(s) {
    if (!/^[0-9]{1,3}$/.test(s)) return false;
    const n = Number(s);
    return n >= 0 && n <= 255;
  }

  function validIpv4(s) {
    if (typeof s !== 'string') return false;
    const t = s.trim();
    const p = t.split('.');
    if (p.length !== 4) return false;
    let allZero = true;
    let all255 = true;
    for (let i = 0; i < 4; i++) {
      if (!validOctet(p[i])) return false;
      const n = Number(p[i]);
      if (n !== 0) allZero = false;
      if (n !== 255) all255 = false;
    }
    return !allZero && !all255;
  }

  function ipv4ToInt(ip) {
    if (!validIpv4(ip)) return null;
    const p = ip.trim().split('.').map(Number);
    return (((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3]) >>> 0;
  }

  function intToIpv4(num) {
    const n = num >>> 0;
    return [
      (n >>> 24) & 255,
      (n >>> 16) & 255,
      (n >>> 8) & 255,
      n & 255
    ].join('.');
  }

  function prefixToMask(pfx) {
    const p = Number(pfx);
    if (!Number.isInteger(p) || p < 1 || p > 30) return '';
    const mask = (0xffffffff << (32 - p)) >>> 0;
    return intToIpv4(mask);
  }

  function maskToPrefix(mask) {
    if (typeof mask !== 'string') return 0;
    const t = mask.trim();
    const mCidr = /^\/?([0-9]{1,2})$/.exec(t);
    if (mCidr) {
      const p = Number(mCidr[1]);
      return (p >= 1 && p <= 30) ? p : 0;
    }
    const val = ipv4ToInt(t);
    if (val === null) return 0;
    let seenZero = false;
    let ones = 0;
    for (let b = 31; b >= 0; b--) {
      if ((val >>> b) & 1) {
        if (seenZero) return 0;
        ones++;
      } else {
        seenZero = true;
      }
    }
    return (ones >= 1 && ones <= 30) ? ones : 0;
  }

  function normalizeNetmask(raw) {
    const t = String(raw || '').trim();
    if (!t) return '';
    const p = maskToPrefix(t);
    if (!p) return '';
    return prefixToMask(p);
  }

  function networkAddress(ip, mask) {
    const a = ipv4ToInt(ip);
    const m = ipv4ToInt(normalizeNetmask(mask));
    if (a === null || m === null) return '';
    return intToIpv4((a & m) >>> 0);
  }

  function sameSubnet(ip1, ip2, mask) {
    const n1 = networkAddress(ip1, mask);
    const n2 = networkAddress(ip2, mask);
    return !!(n1 && n2 && n1 === n2);
  }

  function validHostInSubnet(ip, mask) {
    const a = ipv4ToInt(ip);
    const p = maskToPrefix(mask);
    if (a === null || p < 1 || p > 30) return false;
    const block = Math.pow(2, 32 - p);
    const host = a % block;
    return host > 0 && host < (block - 1);
  }

  function cleanCell(s) {
    if (s == null) return '';
    return String(s).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function cleanMultiline(s) {
    if (s == null) return '';
    return String(s).replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/[ \t]+/g, ' ').trim();
  }

  function decodeXmlEntities(str) {
    if (!str || str.indexOf('&') < 0) return str || '';
    return str.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, function (_, ent) {
      if (ent === 'amp') return '&';
      if (ent === 'lt') return '<';
      if (ent === 'gt') return '>';
      if (ent === 'quot') return '"';
      if (ent === 'apos') return "'";
      if (ent[0] === '#') {
        const code = (ent[1] === 'x' || ent[1] === 'X')
          ? parseInt(ent.slice(2), 16)
          : parseInt(ent.slice(1), 10);
        if (!Number.isFinite(code) || code < 0) return '';
        try { return String.fromCodePoint(code); } catch (e) { return ''; }
      }
      return '';
    });
  }

  function getAttr(attrStr, name) {
    const re = new RegExp('(?:^|\\s)' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*=\\s*"([^"]*)"');
    const m = re.exec(attrStr || '');
    return m ? decodeXmlEntities(m[1]) : '';
  }

  function colLettersToIndex(ref) {
    const m = /^([A-Za-z]+)/.exec(ref || '');
    if (!m) return -1;
    const letters = m[1].toUpperCase();
    let idx = 0;
    for (let i = 0; i < letters.length; i++) {
      idx = idx * 26 + (letters.charCodeAt(i) - 64);
    }
    return idx - 1;
  }

  // --- Minimal ZIP Reader (uses Central Directory sizes; handles data descriptors) ---
  function readU16(bytes, off) {
    return bytes[off] | (bytes[off + 1] << 8);
  }
  function readU32(bytes, off) {
    return (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0;
  }

  async function inflateDeflateRaw(compressed, opts) {
    if (opts && typeof opts.inflateRaw === 'function') {
      const out = opts.inflateRaw(compressed);
      return out instanceof Uint8Array ? out : new Uint8Array(out);
    }
    if (typeof DecompressionStream !== 'function') {
      throw new Error('Browser lacks DecompressionStream(deflate-raw); export as CSV or use a modern browser.');
    }
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    writer.write(compressed);
    writer.close();
    const reader = ds.readable.getReader();
    const chunks = [];
    let total = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        chunks.push(value);
        total += value.length;
      }
    }
    const out = new Uint8Array(total);
    let pos = 0;
    for (let i = 0; i < chunks.length; i++) {
      out.set(chunks[i], pos);
      pos += chunks[i].length;
    }
    return out;
  }

  function decodeUtf8(bytes) {
    if (typeof TextDecoder === 'function') {
      return new TextDecoder('utf-8').decode(bytes);
    }
    let s = '';
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return s;
  }

  function parseZipDirectory(bytes) {
    let eocd = -1;
    const minOff = Math.max(0, bytes.length - 65557);
    for (let i = bytes.length - 22; i >= minOff; i--) {
      if (readU32(bytes, i) === 0x06054b50) {
        eocd = i;
        break;
      }
    }
    if (eocd < 0) throw new Error('Invalid .xlsx file (ZIP End-of-Central-Directory not found).');

    const totalEntries = readU16(bytes, eocd + 10);
    const cdSize = readU32(bytes, eocd + 12);
    const cdOffset = readU32(bytes, eocd + 16);
    if (cdOffset + cdSize > bytes.length) {
      throw new Error('Invalid .xlsx file (truncated ZIP central directory).');
    }

    const entries = {};
    let off = cdOffset;
    for (let i = 0; i < totalEntries && off + 46 <= bytes.length; i++) {
      if (readU32(bytes, off) !== 0x02014b50) break;
      const method = readU16(bytes, off + 10);
      const compSize = readU32(bytes, off + 20);
      const uncompSize = readU32(bytes, off + 24);
      const nameLen = readU16(bytes, off + 28);
      const extraLen = readU16(bytes, off + 30);
      const commentLen = readU16(bytes, off + 32);
      const localOff = readU32(bytes, off + 42);
      const nameBytes = bytes.subarray(off + 46, off + 46 + nameLen);
      const name = decodeUtf8(nameBytes);
      entries[name] = { name, method, compSize, uncompSize, localOff };
      off += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  }

  async function readZipEntryText(bytes, entries, path, opts) {
    const entry = entries[path];
    if (!entry) return null;
    const lo = entry.localOff;
    if (lo + 30 > bytes.length || readU32(bytes, lo) !== 0x04034b50) {
      throw new Error('Corrupt ZIP local header for ' + path);
    }
    const localNameLen = readU16(bytes, lo + 26);
    const localExtraLen = readU16(bytes, lo + 28);
    const dataStart = lo + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + entry.compSize;
    if (dataEnd > bytes.length) {
      throw new Error('Truncated ZIP payload for ' + path);
    }
    const slice = bytes.subarray(dataStart, dataEnd);
    let raw;
    if (entry.method === 0) {
      raw = slice;
    } else if (entry.method === 8) {
      raw = await inflateDeflateRaw(slice, opts);
    } else {
      throw new Error('Unsupported ZIP compression method (' + entry.method + ') in ' + path);
    }
    return decodeUtf8(raw);
  }

  // --- OOXML XML Parsers (shared in browser & Node.js) ---
  function extractTText(xmlFrag) {
    const parts = [];
    const re = /<(?:\w+:)?t(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?t>/g;
    let m;
    while ((m = re.exec(xmlFrag)) !== null) {
      parts.push(decodeXmlEntities(m[1]));
    }
    return parts.join('');
  }

  function parseSharedStrings(xml) {
    if (!xml) return [];
    const out = [];
    const siRe = /<(?:\w+:)?si(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?si>/g;
    let m;
    while ((m = siRe.exec(xml)) !== null) {
      const body = m[1];
      out.push(extractTText(body));
    }
    return out;
  }

  function parseWorkbookSheets(wbXml, relsXml) {
    const relMap = {};
    if (relsXml) {
      const relRe = /<(?:\w+:)?Relationship\s+([^>]*?)\/?>/g;
      let rm;
      while ((rm = relRe.exec(relsXml)) !== null) {
        const id = getAttr(rm[1], 'Id');
        let target = getAttr(rm[1], 'Target');
        if (!id || !target) continue;
        target = target.replace(/^\/+/, '');
        if (!target.startsWith('xl/')) target = 'xl/' + target.replace(/^\.\//, '');
        relMap[id] = target;
      }
    }

    const sheets = [];
    if (wbXml) {
      const shRe = /<(?:\w+:)?sheet\s+([^>]*?)\/?>/g;
      let sm;
      while ((sm = shRe.exec(wbXml)) !== null) {
        const name = getAttr(sm[1], 'name') || ('Sheet' + (sheets.length + 1));
        const rid = getAttr(sm[1], 'r:id') || getAttr(sm[1], 'id');
        const path = relMap[rid] || ('xl/worksheets/sheet' + (sheets.length + 1) + '.xml');
        sheets.push({ name, path });
      }
    }
    return sheets;
  }

  function parseWorksheetXmlToRows(xml, sharedStrings) {
    const rows = [];
    if (!xml) return rows;
    const rowRe = /<(?:\w+:)?row(?:\s([^>]*?))?>([\s\S]*?)<\/(?:\w+:)?row>/g;
    let rm;
    while ((rm = rowRe.exec(xml)) !== null) {
      const rowAttrs = rm[1] || '';
      const rowBody = rm[2] || '';
      const rNumRaw = getAttr(rowAttrs, 'r');
      const rIdx = rNumRaw ? (Number(rNumRaw) - 1) : rows.length;
      const row = [];
      let fallbackCol = 0;

      const cellRe = /<(?:\w+:)?c(?:\s([^>]*?))?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g;
      let cm;
      while ((cm = cellRe.exec(rowBody)) !== null) {
        const cAttrs = cm[1] || '';
        const cBody = cm[2] || '';
        const cRef = getAttr(cAttrs, 'r');
        const cType = getAttr(cAttrs, 't');
        const colIdx = cRef ? colLettersToIndex(cRef) : fallbackCol;
        fallbackCol = colIdx + 1;
        if (colIdx < 0 || colIdx > 128) continue;

        let val = '';
        if (cType === 's') {
          const vm = /<(?:\w+:)?v(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?v>/.exec(cBody);
          if (vm) {
            const siIdx = parseInt(vm[1].trim(), 10);
            if (Number.isInteger(siIdx) && siIdx >= 0 && siIdx < sharedStrings.length) {
              val = sharedStrings[siIdx];
            }
          }
        } else if (cType === 'inlineStr') {
          val = extractTText(cBody);
        } else if (cType === 'str' || cType === 'b') {
          const vm = /<(?:\w+:)?v(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?v>/.exec(cBody);
          if (vm) val = decodeXmlEntities(vm[1]);
        } else {
          const vm = /<(?:\w+:)?v(?:\s[^>]*)?>([\s\S]*?)<\/(?:\w+:)?v>/.exec(cBody);
          if (vm) val = decodeXmlEntities(vm[1]);
        }
        row[colIdx] = val;
      }
      if (row.some(function (v) { return cleanCell(v) !== ''; })) {
        while (rows.length < rIdx) rows.push([]);
        rows[rIdx] = row;
      }
    }
    return rows;
  }

  // --- CSV / TSV Parser ---
  function parseDelimitedText(text) {
    const clean = String(text || '').replace(/^\uFEFF/, '');
    const firstLines = clean.split(/\r?\n/).slice(0, 15).join('\n');
    const counts = {
      ';': (firstLines.match(/;/g) || []).length,
      ',': (firstLines.match(/,/g) || []).length,
      '\t': (firstLines.match(/\t/g) || []).length
    };
    let delim = ',';
    if (counts[';'] > counts[delim]) delim = ';';
    if (counts['\t'] > counts[delim]) delim = '\t';

    const rows = [];
    let row = [];
    let field = '';
    let inQuotes = false;
    for (let i = 0; i < clean.length; i++) {
      const ch = clean[i];
      if (inQuotes) {
        if (ch === '"') {
          if (clean[i + 1] === '"') {
            field += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          field += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === delim) {
        row.push(field);
        field = '';
      } else if (ch === '\r') {
        if (clean[i + 1] === '\n') i++;
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
      } else if (ch === '\n') {
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
      } else {
        field += ch;
      }
    }
    if (field !== '' || row.length > 0) {
      row.push(field);
      rows.push(row);
    }
    return rows;
  }

  // --- Semantic Krones NDC Table & Metadata Parser ---
  function normLabel(s) {
    return cleanCell(s).toLowerCase().replace(/[:._\-]+/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function matchMetaKey(rawLabel) {
    const lbl = normLabel(rawLabel);
    if (!lbl || lbl.length > 42) return '';
    if (/^(customer\s*name|kundenname|customer|kunde)$/.test(lbl)) return 'customer';
    if (/^(location|standort|ort|site)$/.test(lbl)) return 'location';
    if (/^(customer\s*(?:nr|no|number|id)|kunden\s*(?:nr|nummer))$/.test(lbl)) return 'customer_nr';
    if (/^(sap\s*(?:order|auftrags)?\s*(?:nr|no|number)?|auftrags\s*(?:nr|nummer))$/.test(lbl)) return 'sap_order';
    if (/^(plant\s*(?:nr|no|number|id)|werks\s*(?:nr|nummer)|werk)$/.test(lbl)) return 'plant_nr';
    if (/^(network\s*technology\s*equipment|netzwerktechnik\s*equipment)$/.test(lbl)) return 'equipment';
    if (/^(description|beschreibung|linie|line\s*name|anlagenbeschreibung)$/.test(lbl)) return 'description';
    if (/^(subnet\s*id|subnetz\s*id|network\s*id|netz\s*id|subnet|subnetz)$/.test(lbl)) return 'subnet_id';
    if (/^(subnet\s*mask|subnetz\s*maske|netmask|netzmaske|mask)$/.test(lbl)) return 'netmask';
    if (/^(default\s*gateway|standard\s*gateway|gateway|gw)$/.test(lbl)) return 'gateway';
    if (/^(vlan\s*id|vlan)$/.test(lbl)) return 'vlan_id';
    if (/^(ntp\s*server|zeitserver|ntp)$/.test(lbl)) return 'ntp_server';
    if (/^(network\s*type|netzwerk\s*typ|netztyp)$/.test(lbl)) return 'network_type';
    if (/^(last\s*changed|zuletzt\s*ge[aä]ndert|stand|modified)$/.test(lbl)) return 'last_changed';
    return '';
  }

  function mapHeaderCol(raw) {
    const h = normLabel(raw);
    if (!h) return '';
    if (/^(virtual\s*ip|virtuelle\s*ip|vip)$/.test(h)) return 'virtual_ip';
    if (/^(real\s*ip|reale\s*ip|physical\s*ip)$/.test(h)) return 'real_ip';
    if (/^(ip\s*(?:address|adresse|addr)?|ipv4)$/.test(h)) return 'ip';
    if (/^(equipment|equip|maschine\s*nr|komponente|machine\s*id)$/.test(h)) return 'eq';
    if (/^(machine\s*description|maschinenbeschreibung|machine\s*name|maschine|device\s*type|ger[aä]tetyp)$/.test(h)) return 'machine';
    if (/^(description|beschreibung|funktion|function|comment|kommentar|bemerkung|notes?)$/.test(h)) return 'desc';
    if (/^(hostname|host\s*name|host)$/.test(h)) return 'host';
    if (/^(dns\s*(?:entry|name|eintrag)?)$/.test(h)) return 'dns';
    return '';
  }

  function findHeaderRow(rows) {
    let bestIdx = -1;
    let bestScore = 0;
    let bestMap = null;
    const limit = Math.min(rows.length, 60);
    for (let r = 0; r < limit; r++) {
      const row = rows[r] || [];
      const colMap = {};
      let hasIp = false;
      let hasDesc = false;
      let score = 0;
      for (let c = 0; c < row.length; c++) {
        const key = mapHeaderCol(row[c]);
        if (!key) continue;
        if (colMap[key] === undefined) {
          colMap[key] = c;
          score++;
        }
        if (key === 'virtual_ip' || key === 'real_ip' || key === 'ip') hasIp = true;
        if (key === 'desc' || key === 'machine' || key === 'eq' || key === 'host' || key === 'dns') hasDesc = true;
      }
      if (hasIp && hasDesc && score > bestScore) {
        bestScore = score;
        bestIdx = r;
        bestMap = colMap;
      }
    }
    return bestIdx >= 0 ? { index: bestIdx, cols: bestMap } : null;
  }

  function classifyRole(eq, machine, desc, host) {
    const all = [eq, machine, desc, host].join(' ');
    if (/\bswitch\b|ie\d{4}|scalance|hirschmann|-swi\d/i.test(all)) return 'switch';
    if (/vpn[- ]?router|\brouter\b|-rou\d|\br1\d{3}\b/i.test(all)) return 'router';
    if (/consumption data|\benergy\b|-enm\d|\busv\b|\bups\b|energie|stromz[aä]hl/i.test(all)) return 'energy';
    if (/touch[- ]?pc|panel[- ]?pc|\bhmi\d*\b|operator panel|bedienger[aä]t|comfort panel/i.test(all)) return 'hmi';
    if (/main control|machine controller|-plc\d*|\bplc\b|\bsps\b|hauptsteuerung|steuer(?:ung)?|pe control|valve controller|\bgrouping\b/i.test(all)) return 'plc';
    if (/\bipc\d*\b|dart[- ]?pc|datenaufzeichn|kamera|camera|vision|checkmat|-drp\d/i.test(all)) return 'ipc';
    if (/converter|servo|\bdrive\b|frequenzumrichter|umrichter|antrieb|-brc\d|gluing|hotmelt|-glu\d/i.test(all)) return 'drive';
    if (/\boem\d*\b|customer device|kunden|fernwartung/i.test(all)) return 'oem';
    return 'device';
  }

  function parseIpMaybeCidr(raw) {
    const t = cleanCell(raw);
    const m = /^([0-9]{1,3}(?:\.[0-9]{1,3}){3})(?:\s*\/\s*([0-9]{1,2}))?$/.exec(t);
    if (!m) return { ip: '', mask: '' };
    const ip = validIpv4(m[1]) ? m[1] : '';
    const mask = m[2] ? prefixToMask(Number(m[2])) : '';
    return { ip, mask };
  }

  function firstCleanIp(row, cols, keys) {
    for (let i = 0; i < keys.length; i++) {
      const idx = cols[keys[i]];
      if (idx === undefined) continue;
      const v = cleanCell(row[idx]);
      if (validIpv4(v)) return v;
    }
    return '';
  }

  function parseWorksheetRows(rows, sheetName, fileName) {
    const warnings = [];
    const meta = {
      customer: '',
      location: '',
      customer_nr: '',
      sap_order: '',
      plant_nr: '',
      equipment: '',
      description: '',
      subnet_id: '',
      netmask: '',
      gateway: '',
      vlan_id: '',
      ntp_server: '',
      network_type: '',
      last_changed: '',
      source_file: cleanCell(fileName || '')
    };

    const hdr = findHeaderRow(rows);
    const metaEnd = hdr ? hdr.index : Math.min(rows.length, 30);

    // Scan metadata key/value pairs across all columns above the table header
    for (let r = 0; r < metaEnd; r++) {
      const row = rows[r] || [];
      for (let c = 0; c < row.length; c++) {
        const key = matchMetaKey(row[c]);
        if (!key) continue;
        // Find next non-empty cell on the same row
        let rawVal = '';
        for (let k = c + 1; k < Math.min(row.length, c + 4); k++) {
          const candidate = row[k];
          if (cleanCell(candidate) !== '') {
            rawVal = candidate;
            c = k;
            break;
          }
        }
        if (!rawVal) continue;
        if (meta[key]) continue;
        if (key === 'equipment') {
          meta[key] = cleanMultiline(rawVal).replace(/\n+/g, ' ').slice(0, 128);
        } else {
          meta[key] = cleanCell(rawVal);
        }
      }
    }

    // Normalize subnet_id & netmask (support CIDR like 10.245.16.128/25 or /25 mask)
    if (meta.subnet_id) {
      const parsed = parseIpMaybeCidr(meta.subnet_id);
      meta.subnet_id = parsed.ip;
      if (parsed.mask && !meta.netmask) meta.netmask = parsed.mask;
    }
    if (meta.netmask) {
      const norm = normalizeNetmask(meta.netmask);
      if (norm) {
        meta.netmask = norm;
      } else {
        warnings.push('Unrecognized netmask "' + meta.netmask + '"; defaulting to 255.255.255.0.');
        meta.netmask = '';
      }
    }
    if (meta.gateway) {
      const parsedGw = parseIpMaybeCidr(meta.gateway);
      meta.gateway = parsedGw.ip;
      if (parsedGw.mask && !meta.netmask) meta.netmask = parsedGw.mask;
    }

    if (!hdr) {
      warnings.push('No IP/device table header found in sheet "' + (sheetName || '') + '".');
      return {
        sheetName: sheetName || 'Sheet1',
        meta,
        subnet_id: meta.subnet_id,
        netmask: meta.netmask || '255.255.255.0',
        gateway: meta.gateway,
        vlan_id: meta.vlan_id,
        tech_ips: [],
        tech_candidates: [],
        probe_ips: meta.gateway ? [meta.gateway] : [],
        devices: [],
        warnings,
        suggested_name: cleanCell(fileName || sheetName || 'Krones Line').slice(0, 64),
        raw_rows_count: rows.length
      };
    }

    const cols = hdr.cols;
    const rawEntries = [];
    for (let r = hdr.index + 1; r < rows.length; r++) {
      const row = rows[r] || [];
      const vip = cols.virtual_ip !== undefined ? cleanCell(row[cols.virtual_ip]) : '';
      const rip = cols.real_ip !== undefined ? cleanCell(row[cols.real_ip]) : '';
      const ipPlain = cols.ip !== undefined ? cleanCell(row[cols.ip]) : '';
      const anyIp = (validIpv4(rip) ? rip : '') || (validIpv4(vip) ? vip : '') || (validIpv4(ipPlain) ? ipPlain : '');
      if (!anyIp) continue;

      const eq = cols.eq !== undefined ? cleanCell(row[cols.eq]) : '';
      const machine = cols.machine !== undefined ? cleanCell(row[cols.machine]) : '';
      const desc = cols.desc !== undefined ? cleanCell(row[cols.desc]) : '';
      let host = cols.host !== undefined ? cleanCell(row[cols.host]) : '';
      const dns = cols.dns !== undefined ? cleanCell(row[cols.dns]) : '';
      if (!host && dns) host = dns;
      if (host && /^'/.test(host)) host = host.slice(1);
      // Drop placeholder hostnames that aren't valid DNS labels
      if (host && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(host)) host = '';

      rawEntries.push({ vip, rip, ipPlain, anyIp, eq, machine, desc, host });
    }

    if (!meta.netmask) {
      meta.netmask = '255.255.255.0';
      warnings.push('Netmask missing in sheet; defaulted to 255.255.255.0 (verify before saving).');
    }
    if (!meta.subnet_id) {
      const anchor = meta.gateway || (rawEntries[0] ? rawEntries[0].anyIp : '');
      if (anchor) {
        meta.subnet_id = networkAddress(anchor, meta.netmask);
        warnings.push('Subnet ID inferred as ' + meta.subnet_id + ' from ' + anchor + '.');
      }
    }

    const techIps = [];
    const techSeen = {};
    const devices = [];
    const devSeen = {};

    for (let i = 0; i < rawEntries.length; i++) {
      const e = rawEntries[i];
      // Prefer Real IP if valid & in subnet, else Virtual IP if in subnet, else plain IP
      let chosenIp = '';
      let altRealIp = '';
      const candidates = [e.rip, e.vip, e.ipPlain].filter(validIpv4);
      if (meta.subnet_id && meta.netmask) {
        for (let k = 0; k < candidates.length; k++) {
          if (sameSubnet(candidates[k], meta.subnet_id, meta.netmask)) {
            chosenIp = candidates[k];
            break;
          }
        }
      }
      if (!chosenIp) chosenIp = e.anyIp;
      if (validIpv4(e.rip) && e.rip !== chosenIp) altRealIp = e.rip;

      const isTech = TECH_RE.test([e.desc, e.machine, e.eq, e.host].join(' '));
      if (isTech) {
        const validInNet = !meta.subnet_id || sameSubnet(chosenIp, meta.subnet_id, meta.netmask);
        const notGw = !meta.gateway || chosenIp !== meta.gateway;
        if (validInNet && notGw && validHostInSubnet(chosenIp, meta.netmask)) {
          if (!techSeen[chosenIp]) {
            techSeen[chosenIp] = true;
            techIps.push(chosenIp);
          }
        } else {
          warnings.push('Skipped out-of-subnet or gateway technician IP: ' + chosenIp);
        }
        continue;
      }

      if (meta.subnet_id && !sameSubnet(chosenIp, meta.subnet_id, meta.netmask)) {
        // Keep out-of-subnet rows only if no alternate real IP is in subnet; warn softly
        continue;
      }

      const role = classifyRole(e.eq, e.machine, e.desc, e.host);
      if (devSeen[chosenIp]) continue;
      devSeen[chosenIp] = true;
      const dev = {
        ip: chosenIp,
        eq: e.eq.slice(0, 32),
        machine: e.machine.slice(0, 80),
        desc: e.desc.slice(0, 96),
        host: e.host.slice(0, 64),
        role: role
      };
      if (altRealIp) dev.real_ip = altRealIp;
      devices.push(dev);
    }

    if (techIps.length === 0) {
      warnings.push('No "Service technician" / "Servicetechniker" IP rows found — select technician IPs manually below.');
    }

    // Build up to 4 unique probe IPs (GW, router, first 2 PLCs, fallback first switches)
    const probeIps = [];
    const probeSeen = {};
    function pushProbe(ip) {
      if (!ip || !validIpv4(ip) || probeSeen[ip] || probeIps.length >= 4) return;
      if (meta.subnet_id && !sameSubnet(ip, meta.subnet_id, meta.netmask)) return;
      if (!validHostInSubnet(ip, meta.netmask)) return;
      probeSeen[ip] = true;
      probeIps.push(ip);
    }
    pushProbe(meta.gateway);
    devices.filter(function (d) { return d.role === 'router'; }).forEach(function (d) { pushProbe(d.ip); });
    devices.filter(function (d) { return d.role === 'plc'; }).forEach(function (d) { pushProbe(d.ip); });
    devices.filter(function (d) { return d.role === 'switch'; }).forEach(function (d) { pushProbe(d.ip); });

    // Clean human-readable suggested profile name (max 64 chars)
    let sugParts = [];
    if (meta.customer) {
      const custShort = meta.customer.replace(/\b(PJSC|LLC|GMBH|AG|SRL|SA|INC|LTD|CO|BV|NV)\b\.?/gi, '').replace(/\s+/g, ' ').trim();
      sugParts.push(custShort || meta.customer);
    }
    if (meta.description) sugParts.push(meta.description);
    else if (meta.location) sugParts.push(meta.location);
    if (meta.plant_nr && sugParts.join(' - ').length < 48) sugParts.push(meta.plant_nr);
    let suggestedName = sugParts.join(' - ').trim();
    if (!suggestedName) {
      suggestedName = cleanCell(String(fileName || sheetName || 'Krones Line').replace(/\.(xlsx|csv|tsv)$/i, ''));
    }
    if (suggestedName.length > 64) suggestedName = suggestedName.slice(0, 64).trim();

    return {
      sheetName: sheetName || 'Sheet1',
      meta,
      subnet_id: meta.subnet_id,
      netmask: meta.netmask,
      gateway: meta.gateway,
      vlan_id: meta.vlan_id,
      tech_ips: techIps,
      tech_candidates: techIps.slice(),
      probe_ips: probeIps,
      devices,
      warnings,
      suggested_name: suggestedName,
      raw_rows_count: rows.length
    };
  }

  function buildCatalogPayload(sheet, overrides) {
    const ov = overrides || {};
    const meta = Object.assign({}, sheet.meta || {});
    if (ov.netmask) meta.netmask = ov.netmask;
    if (ov.gateway !== undefined) meta.gateway = ov.gateway;
    if (ov.subnet_id) meta.subnet_id = ov.subnet_id;
    const devices = (ov.devices || sheet.devices || []).slice(0, 300).map(function (d) {
      const item = {
        ip: String(d.ip || '').trim(),
        eq: cleanCell(d.eq || '').slice(0, 32),
        machine: cleanCell(d.machine || '').slice(0, 80),
        desc: cleanCell(d.desc || '').slice(0, 96),
        host: cleanCell(d.host || '').slice(0, 64),
        role: cleanCell(d.role || 'device').toLowerCase()
      };
      if (d.real_ip && d.real_ip !== item.ip) item.real_ip = String(d.real_ip).trim();
      return item;
    });
    return { meta, devices };
  }

  async function parseFile(arrayBuffer, fileName, opts) {
    const name = String(fileName || '');
    const lower = name.toLowerCase();
    const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);

    if (lower.endsWith('.csv') || lower.endsWith('.tsv')) {
      const text = decodeUtf8(bytes);
      const rows = parseDelimitedText(text);
      const parsed = parseWorksheetRows(rows, name.replace(/\.(csv|tsv)$/i, '') || 'CSV', name);
      return { fileName: name, sheets: [parsed], primaryIndex: 0 };
    }

    if (!lower.endsWith('.xlsx')) {
      throw new Error('Unsupported file format. Please upload an .xlsx or .csv Krones NDC export.');
    }

    const entries = parseZipDirectory(bytes);
    const wbXml = await readZipEntryText(bytes, entries, 'xl/workbook.xml', opts);
    const relsXml = await readZipEntryText(bytes, entries, 'xl/_rels/workbook.xml.rels', opts);
    const ssXml = await readZipEntryText(bytes, entries, 'xl/sharedStrings.xml', opts);
    const sharedStrings = parseSharedStrings(ssXml);

    let sheetDefs = parseWorkbookSheets(wbXml, relsXml);
    if (sheetDefs.length === 0) {
      const fallback = Object.keys(entries).filter(function (p) { return /^xl\/worksheets\/sheet\d+\.xml$/.test(p); }).sort();
      sheetDefs = fallback.map(function (p, i) { return { name: 'Sheet' + (i + 1), path: p }; });
    }
    if (sheetDefs.length === 0) {
      throw new Error('No worksheets found inside .xlsx archive.');
    }

    const sheets = [];
    for (let i = 0; i < sheetDefs.length; i++) {
      const sd = sheetDefs[i];
      const shXml = await readZipEntryText(bytes, entries, sd.path, opts);
      if (!shXml) continue;
      const rows = parseWorksheetXmlToRows(shXml, sharedStrings);
      sheets.push(parseWorksheetRows(rows, sd.name, name));
    }
    if (sheets.length === 0) {
      throw new Error('Worksheets in .xlsx archive could not be read.');
    }

    let primaryIndex = 0;
    let bestScore = -1;
    for (let i = 0; i < sheets.length; i++) {
      const s = sheets[i];
      const sc = s.tech_ips.length * 10 + s.devices.length + (s.gateway ? 5 : 0);
      if (sc > bestScore) {
        bestScore = sc;
        primaryIndex = i;
      }
    }
    return { fileName: name, sheets, primaryIndex };
  }

  return {
    TECH_RE,
    validIpv4,
    normalizeNetmask,
    maskToPrefix,
    prefixToMask,
    networkAddress,
    sameSubnet,
    validHostInSubnet,
    classifyRole,
    parseDelimitedText,
    parseWorksheetRows,
    buildCatalogPayload,
    parseFile
  };
});
