/* Tableau workbook builder: CSV text + chart spec -> .twbx bytes (zip with Book.twb + Data/file.csv).
   Works in browser and node. */
(function (root) {
  const X = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/'/g, "&apos;").replace(/"/g, "&quot;");
  const B = s => String(s).replace(/\]/g, "]]");

  function parseCSV(text) {
    const rows = []; let row = [], cur = "", q = false;
    text = String(text).replace(/\r/g, "");
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) { if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += c; }
      else if (c === '"') q = true;
      else if (c === ",") { row.push(cur); cur = ""; }
      else if (c === "\n") { row.push(cur); rows.push(row); row = []; cur = ""; }
      else cur += c;
    }
    if (cur !== "" || row.length) { row.push(cur); rows.push(row); }
    return rows.filter(r => r.some(v => v.trim() !== ""));
  }

  /* column types from the data */
  function profile(csv) {
    const rows = parseCSV(csv), head = rows[0].map(h => h.trim()), body = rows.slice(1);
    return head.map((name, i) => {
      const vals = body.map(r => (r[i] || "").trim()).filter(v => v !== "" && !/^(na|nan|null|\?)$/i.test(v));
      let dt = "string";
      if (vals.length && vals.every(v => /^-?\d+$/.test(v))) dt = "integer";
      else if (vals.length && vals.every(v => /^-?\d*\.?\d+(e-?\d+)?$/i.test(v))) dt = "real";
      else if (vals.length && vals.every(v => /^\d{4}-\d{2}-\d{2}( \d{2}:\d{2}(:\d{2})?)?$/.test(v) || /^\d{1,2}[/-]\d{1,2}[/-]\d{4}$/.test(v))) dt = "date";
      const num = dt === "integer" || dt === "real";
      const lat = num && /^(lat|latitude)$/i.test(name), lon = num && /^(lon|lng|long|longitude)$/i.test(name);
      const idLike = dt === "integer" && /(^id$|_id$|^id_|year|code|zip|postcode)/i.test(name);
      return { name, dt, role: num && !idLike ? "measure" : "dimension", type: num && !idLike ? "quantitative" : (dt === "date" ? "ordinal" : "nominal"), lat, lon, ordinal: i };
    });
  }

  const AGG = { SUM: ["Sum", "sum"], AVG: ["Avg", "avg"], AVERAGE: ["Avg", "avg"], MEAN: ["Avg", "avg"], COUNT: ["Count", "cnt"], CNT: ["Count", "cnt"],
    COUNTD: ["CountD", "ctd"], MIN: ["Min", "min"], MAX: ["Max", "max"], MEDIAN: ["Median", "med"], YEAR: ["Year", "yr"], MONTH: ["Month", "mn"] };

  function build(opts) {
    const csv = String(opts.csv || "").trim();
    const file = (opts.filename || "data.csv").replace(/[^\w.\-]/g, "_").replace(/(\.csv)?$/i, ".csv");
    const cols = profile(csv), byName = {};
    cols.forEach(c => byName[c.name.toLowerCase()] = c);
    const tag = Date.now().toString(36);
    const DS = "federated." + tag + "ds", TS = "textscan." + tag + "ts", cap = file.replace(/\.csv$/i, "");
    const problems = [];

    /* resolve "SUM(price)" / "price" -> column instance */
    function field(spec) {
      if (!spec) return null;
      let s = String(spec).trim(), agg = null;
      const m = s.match(/^([A-Za-z]+)\s*\(\s*(.+?)\s*\)$/);
      if (m && AGG[m[1].toUpperCase()]) { agg = m[1].toUpperCase(); s = m[2]; }
      s = s.replace(/^\[|\]$/g, "");
      const c = byName[s.toLowerCase()] || cols.find(k => k.name.toLowerCase().replace(/[\s_-]/g, "") === s.toLowerCase().replace(/[\s_-]/g, ""));
      if (!c) { problems.push(`Field "${spec}" is not in the dataset.`); return null; }
      if (!agg && c.role === "measure") agg = c.lat || c.lon ? "AVG" : "SUM";
      if (agg === "YEAR" || agg === "MONTH") {
        const [d, p] = AGG[agg]; return { col: c, deriv: d, inst: `[${p}:${B(c.name)}:ok]`, type: "ordinal" };
      }
      if (agg) { const [d, p] = AGG[agg]; return { col: c, deriv: d, inst: `[${p}:${B(c.name)}:qk]`, type: "quantitative" }; }
      return { col: c, deriv: "None", inst: `[none:${B(c.name)}:${c.type === "quantitative" ? "qk" : "nk"}]`, type: c.type === "quantitative" ? "quantitative" : "nominal" };
    }
    const colXml = c => `<column datatype='${c.dt}' name='[${X(B(c.name))}]' role='${c.role}'${c.lat ? " semantic-role='[Geographical].[Latitude]'" : c.lon ? " semantic-role='[Geographical].[Longitude]'" : ""} type='${c.type}' />`;
    const ref = f => `[${DS}].${X(f.inst)}`;

    const MARK = { bar: "Bar", "stacked bar": "Bar", stacked_bar: "Bar", line: "Line", area: "Area", pie: "Pie", circle: "Circle", scatter: "Circle", map: "Circle", square: "Square", text: "Text", table: "Text", automatic: "Automatic" };
    const sheets = (opts.sheets || []).slice(0, 8).map((sh, i) => {
      const name = String(sh.name || `Sheet ${i + 1}`).replace(/[\[\]]/g, "").slice(0, 60) || `Sheet ${i + 1}`;
      const kind = String(sh.mark || sh.type || "automatic").toLowerCase();
      const mark = MARK[kind] || "Automatic";
      let rows = [].concat(sh.rows || []).map(field).filter(Boolean);
      let colsF = [].concat(sh.cols || sh.columns || []).map(field).filter(Boolean);
      const enc = {};
      for (const k of ["color", "size", "label", "detail", "text", "angle"]) { const f = sh[k] ? field(sh[k]) : null; if (f) enc[k] = f; }
      if (mark === "Pie") { rows = []; colsF = []; if (!enc.angle && sh.size) { enc.angle = enc.size; delete enc.size; } }
      if (kind === "map") {
        const la = cols.find(c => c.lat), lo = cols.find(c => c.lon);
        if (la && lo) { rows = [field("AVG(" + la.name + ")")]; colsF = [field("AVG(" + lo.name + ")")]; }
        else problems.push(`Sheet "${name}": a map needs Latitude and Longitude columns.`);
      }
      const used = [...rows, ...colsF, ...Object.values(enc)];
      const uniqCols = [...new Map(used.map(f => [f.col.name, f.col])).values()];
      const uniqInst = [...new Map(used.map(f => [f.inst, f])).values()];
      const shelf = fs => fs.length ? fs.map(ref).join(" / ") : "";
      const encXml = Object.entries(enc).map(([k, f]) => k === "angle" ? `<wedge-size column='${ref(f)}' />` : `<${k} column='${ref(f)}' />`).join("");
      const sort = sh.sort && rows[0] && rows[0].type === "nominal" && colsF[0]
        ? `<computed-sort column='${ref(rows[0])}' direction='${/asc/i.test(sh.sort) ? "ASC" : "DESC"}' using='${ref(colsF[0])}' />` : "";
      const xml = `
    <worksheet name='${X(name)}'>
      <layout-options><title><formatted-text><run>${X(sh.title || name)}</run></formatted-text></title></layout-options>
      <table>
        <view>
          <datasources><datasource caption='${X(cap)}' name='${DS}' /></datasources>
          <datasource-dependencies datasource='${DS}'>
            ${uniqCols.map(colXml).join("\n            ")}
            ${uniqInst.map(f => `<column-instance column='[${X(B(f.col.name))}]' derivation='${f.deriv}' name='${X(f.inst)}' pivot='key' type='${f.type}' />`).join("\n            ")}
          </datasource-dependencies>
          ${sort}
          <aggregation value='true' />
        </view>
        <style />
        <panes>
          <pane selection-relaxation-option='selection-relaxation-allow'>
            <view><breakdown value='auto' /></view>
            <mark class='${mark}' />
            ${encXml ? `<encodings>${encXml}</encodings>` : ""}
            ${enc.label || mark === "Pie" ? "<style><style-rule element='mark'><format attr='mark-labels-show' value='true' /></style-rule></style>" : ""}
          </pane>
        </panes>
        <rows>${shelf(rows)}</rows>
        <cols>${shelf(colsF)}</cols>
      </table>
    </worksheet>`;
      return { name, xml };
    });

    const dname = opts.dashboard && sheets.length ? String(opts.dashboard.name || "Dashboard 1").replace(/[\[\]]/g, "").slice(0, 60) : null;
    let dash = "";
    if (dname) {
      const inDash = sheets.filter(s => !opts.dashboard.sheets || !opts.dashboard.sheets.length || opts.dashboard.sheets.map(String).includes(s.name));
      const list = inDash.length ? inDash : sheets, n = list.length, colsN = n <= 2 ? n : 2, rowsN = Math.ceil(n / colsN);
      const W = 98400, H = 94000, w = Math.floor(W / colsN), h = Math.floor(H / rowsN);
      let id = 10;
      const zones = list.map((s, i) => `<zone h='${h}' id='${id++}' name='${X(s.name)}' w='${w}' x='${800 + (i % colsN) * w}' y='${5000 + Math.floor(i / colsN) * h}' />`).join("\n            ");
      dash = `
  <dashboards>
    <dashboard name='${X(dname)}'>
      <layout-options><title><formatted-text><run>${X(opts.dashboard.title || dname)}</run></formatted-text></title></layout-options>
      <style />
      <size maxheight='800' maxwidth='1200' minheight='800' minwidth='1200' />
      <zones>
        <zone h='100000' id='2' type-v2='layout-basic' w='100000' x='0' y='0'>
          <zone h='4000' id='3' type-v2='title' w='98400' x='800' y='800' />
          ${zones}
        </zone>
      </zones>
    </dashboard>
  </dashboards>`;
    }

    const cards = `<cards><edge name='left'><strip size='160'><card type='pages' /><card type='filters' /><card type='marks' /></strip></edge><edge name='top'><strip size='2147483647'><card type='columns' /></strip><strip size='2147483647'><card type='rows' /></strip><strip size='31'><card type='title' /></strip></edge></cards>`;
    const windows = sheets.map((s, i) => `    <window class='worksheet'${!dname && i === 0 ? " maximized='true'" : ""} name='${X(s.name)}'>${cards}</window>`).join("\n") +
      (dname ? `\n    <window class='dashboard' maximized='true' name='${X(dname)}' />` : "");

    const relCols = cols.map(c => `<column datatype='${c.dt === "date" ? "date" : c.dt}' name='${X(c.name)}' ordinal='${c.ordinal}' />`).join("\n            ");
    const twb = `<?xml version='1.0' encoding='utf-8' ?>
<workbook source-platform='win' version='18.1' xmlns:user='http://www.tableausoftware.com/xml/user'>
  <preferences />
  <datasources>
    <datasource caption='${X(cap)}' inline='true' name='${DS}' version='18.1'>
      <connection class='federated'>
        <named-connections>
          <named-connection caption='${X(cap)}' name='${TS}'>
            <connection class='textscan' directory='Data' filename='${X(file)}' password='' server='' />
          </named-connection>
        </named-connections>
        <relation connection='${TS}' name='${X(file)}' table='[${X(B(file.replace(/\.csv$/i, "#csv")))}]' type='table'>
          <columns character-set='UTF-8' header='yes' locale='en_US' separator=','>
            ${relCols}
          </columns>
        </relation>
      </connection>
      <aliases enabled='yes' />
      ${cols.map(colXml).join("\n      ")}
    </datasource>
  </datasources>
  <worksheets>${sheets.map(s => s.xml).join("")}
  </worksheets>${dash}
  <windows source-height='30'>
${windows}
  </windows>
</workbook>
`;
    return { twb, file, csv: csv + "\n", problems, sheets: sheets.map(s => s.name), dashboard: dname };
  }

  /* minimal zip (store) */
  const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  function crc32(b) { let c = 0xFFFFFFFF; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
  function zip(files) {
    const enc = new TextEncoder(), parts = [], central = []; let off = 0;
    const d = new Date(), dt = ((d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)) & 0xFFFF,
      dd = (((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()) & 0xFFFF;
    for (const [path, content] of files) {
      const nm = enc.encode(path), data = typeof content === "string" ? enc.encode(content) : content, crc = crc32(data);
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
      h.setUint16(10, dt, true); h.setUint16(12, dd, true); h.setUint32(14, crc, true); h.setUint32(18, data.length, true);
      h.setUint32(22, data.length, true); h.setUint16(26, nm.length, true); h.setUint16(28, 0, true);
      parts.push(new Uint8Array(h.buffer), nm, data);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
      c.setUint16(10, 0, true); c.setUint16(12, dt, true); c.setUint16(14, dd, true); c.setUint32(16, crc, true);
      c.setUint32(20, data.length, true); c.setUint32(24, data.length, true); c.setUint16(28, nm.length, true);
      c.setUint32(42, off, true);
      central.push(new Uint8Array(c.buffer), nm);
      off += 30 + nm.length + data.length;
    }
    const csize = central.reduce((s, a) => s + a.length, 0), e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
    e.setUint32(12, csize, true); e.setUint32(16, off, true);
    const all = [...parts, ...central, new Uint8Array(e.buffer)], out = new Uint8Array(all.reduce((s, a) => s + a.length, 0));
    let p = 0; for (const a of all) { out.set(a, p); p += a.length; }
    return out;
  }
  function twbx(opts) { const b = build(opts); return { ...b, bytes: zip([["Book.twb", b.twb], ["Data/" + b.file, b.csv]]) }; }

  root.TabGen = { build, twbx, profile, parseCSV };
  if (typeof module !== "undefined") module.exports = root.TabGen;
})(typeof window !== "undefined" ? window : globalThis);
