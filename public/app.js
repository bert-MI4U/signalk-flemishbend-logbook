let autoRefresh=null,leafletMap=null;
// Whole-route bounds of the map on screen. The print layout resizes the map
// container (fixed 300px high, A4 width) but Leaflet keeps the old centre/zoom
// on its own — so the PDF showed the map as framed on screen, cropped from
// the left. Printing refits to these bounds instead.
let _mapFitBounds=null, _printPrevView=null;
const PRINT_MAP_W=716; // A4 (210mm) minus 2x10mm @page margins, minus card borders, in CSS px

// ── Inline map replay state ────────────────────────────────────────────────
// Kept at module level so slider/play events can access it without closures
const RP = {
  frames: [], idx: 0, speed: 5, playing: false, timer: null,
  marker: null, polyDone: null, loaded: false, fn: null
};

function rpBoatIcon(cog) {
  const deg = cog != null ? Math.round(+cog) : 0;
  // Wrapper div rotates; SVG points north (up) at 0°
  return L.divIcon({
    className: '',
    html: `<div style="width:22px;height:28px;transform:rotate(${deg}deg);transform-origin:center center">
      <svg width="22" height="28" viewBox="0 0 22 28">
        <polygon points="11,2 20,24 11,19 2,24" fill="#2dd4bf" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/>
      </svg>
    </div>`,
    iconSize: [22, 28],
    iconAnchor: [11, 14]
  });
}

function rpBarRenderFrame(idx) {
  if (!RP.frames.length) return;
  RP.idx = Math.max(0, Math.min(RP.frames.length - 1, Math.round(idx)));
  const f = RP.frames[RP.idx];

  // Slider (one step per track point)
  const slider = document.getElementById('rp-bar-slider');
  if (slider) slider.value = RP.idx;

  // Time
  const tnow = document.getElementById('rp-bar-tnow');
  if (tnow) tnow.textContent = fmtHM(new Date(f.t).toISOString());

  // Instrument bar
  const inst = document.getElementById('rp-bar-inst');
  if (inst) {
    inst.innerHTML = f.depth != null ? `<span>🏊 <b>${nf((+f.depth),1)}m</b></span>` : '';
  }
  rpBarRenderTable();

  // Map: move boat marker
  if (leafletMap && f.lat && f.lon) {
    if (!RP.marker) {
      RP.marker = L.marker([f.lat, f.lon], { icon: rpBoatIcon(f.cog), zIndexOffset: 2000 })
        .addTo(leafletMap);
    } else {
      RP.marker.setLatLng([f.lat, f.lon]);
      RP.marker.setIcon(rpBoatIcon(f.cog));
    }
    // Done track (update every 5 frames)
    if (RP.polyDone && (RP.idx % 5 === 0 || RP.idx === RP.frames.length - 1)) {
      const pts = RP.frames.slice(0, RP.idx + 1).filter(x => x.lat && x.lon).map(x => [x.lat, x.lon]);
      RP.polyDone.setLatLngs(pts);
    }
  }
}

/** Position in degrees and decimal minutes, e.g. 51°31.234′N 3°58.123′E. */
function rpFmtPos(lat, lon) {
  const part = (v, pos, neg) => {
    const total = Math.round(Math.abs(v) * 60000) / 1000;
    const deg = Math.floor(total / 60);
    return deg + '°' + nf(total - deg * 60, 3) + '′' + (v < 0 ? neg : pos);
  };
  return part(lat, 'N', 'S') + ' ' + part(lon, 'E', 'W');
}

/** Three track points under the slider; the selected one is always in the middle. */
function rpBarRenderTable() {
  const el = document.getElementById('rp-bar-table');
  if (!el) return;
  const speed = v => v != null ? nf(cvtSpeed(+v), 1) + uSpeed() : '—';
  const wind = v => v != null ? nf(cvtWind(+v), P.windUnit === 'bft' ? 0 : 1) + uWind() : '—';
  const dist = v => v != null ? nf(cvtDist(+v), 2) + uDist() : '—';
  const deg = v => v != null ? Math.round(+v) + '°' : '—';
  const cols = [
    [t('position'), f => rpFmtPos(f.lat, f.lon)],
    ['LOG', f => dist(f.log)],
    ['SOG', f => speed(f.sog)],
    ['COG', f => deg(f.cog)],
    ['STW', f => speed(f.stw)],
    ['HDG', f => deg(f.hdg)],
    ['TWS', f => wind(f.tws)],
    ['TWD', f => deg(f.twd)],
    ['AWS', f => wind(f.aws)],
    ['AWA', f => deg(f.awa), f => f.awa != null ? (+f.awa >= 0 ? '#22c55e' : '#f87171') : ''],
    [t('distance'), f => dist(f.dist)]
  ];
  const row = offset => {
    const f = RP.frames[RP.idx + offset];
    return `<tr${offset === 0 ? ' class="sel"' : ''}>` + cols.map(([, value, color]) =>
      f ? `<td${color && color(f) ? ` style="color:${color(f)}"` : ''}>${value(f)}</td>` : '<td>&nbsp;</td>'
    ).join('') + '</tr>';
  };
  el.innerHTML = `<table><thead><tr>${cols.map(c => `<th>${c[0]}</th>`).join('')}</tr></thead>` +
    `<tbody>${[-1, 0, 1].map(row).join('')}</tbody></table>`;
}

function rpBarStop() {
  RP.playing = false;
  if (RP.timer) { clearInterval(RP.timer); RP.timer = null; }
  const btn = document.getElementById('rp-bar-play');
  if (btn) btn.textContent = '▶';
}

function rpBarPlay() {
  if (!RP.frames.length) return;
  RP.playing = true;
  const btn = document.getElementById('rp-bar-play');
  if (btn) btn.textContent = '⏸';
  RP.timer = setInterval(() => {
    if (!RP.playing) { clearInterval(RP.timer); RP.timer = null; return; }
    const next = RP.idx + RP.speed / 10;
    if (next >= RP.frames.length - 1) { rpBarRenderFrame(RP.frames.length - 1); rpBarStop(); return; }
    rpBarRenderFrame(next);
  }, 100);
}

function rpBarToggle(fn) {
  if (RP.playing) { rpBarStop(); return; }
  if (!RP.loaded || !RP.frames.length) return; // still loading
  rpBarPlay();
}

function rpBarSpeed(s) {
  RP.speed = s;
  [1,5,30,60].forEach(n => {
    const el = document.getElementById('rp-bs' + n);
    if (el) el.classList.toggle('active', n === s);
  });
}
let currentLogDate=null; // ISO date string from stats, used for manual events
let activeLogFile=null; // currently active log filename (from /api/stats)
let activeIsLive=false; // true if data received in last 60s

// ── i18n ──────────────────────────────────────────
let T={};        // current translation dict
let LANGS=[];    // languages the server offers [{code,name}]
let curLang='en';
let currentView=null; // {type:'list'} or {type:'detail',fn:'...'}

async function loadLang(code){
  try{
    T=await api('/api/lang/'+code);
    curLang=code;
  }catch(e){console.error('Lang load:',e);T={};}
}

// Translation helper with fallback and {0},{1} replacement
function t(key,...args){
  let s=T[key]||key;
  args.forEach((a,i)=>{s=s.replace(`{${i}}`,nfAuto(a));});   // 12.3 reads 12,3 in Dutch
  return s;
}

// ── Event text ───────────────────────────────────
// Events are stored language-neutral — automatic ones as detailKey + detailArgs, manual
// engine events as engineState only — and get their text here, in THIS device's language.
// Older manual engine events saved the default text itself ("Engine started"); those
// defaults, in either language, are shown translated too. Text typed by the user is kept.
const LEGACY_ENGINE_TEXTS=['Engine started','Engine stopped','Motor gestart','Motor gestopt'];
const PLACE_KEYS={anchorDropped:'anchorDroppedAt',mooredStart:'mooredStartAt',stationaryStart:'stationaryStartAt'};
function evText(ev){
  if(ev.detailKey&&ev.place&&PLACE_KEYS[ev.detailKey]) return t(PLACE_KEYS[ev.detailKey],...(ev.detailArgs||[]),ev.place);
  if(ev.detailKey) return t(ev.detailKey,...(ev.detailArgs||[]));
  if(ev.type==='engine'&&ev.engineState&&(!ev.detail||LEGACY_ENGINE_TEXTS.includes(ev.detail)))
    return t(ev.engineState==='on'?'engineStarted':'engineStopped');
  return ev.detail||'';
}
// How a note finds its event. Must match noteKeysFor() in index.js: the event's own text,
// or '@detailKey' for automatic events, whose text differs per language.
function evId(ev){ return ev.detailKey?('@'+ev.detailKey):(ev.detail||''); }

// Hour meter on an engine event: "⏱ 622.8 ~" estimated from the engine run, "⏱ 622.9 ✓" when
// someone typed in the reading from the engine panel. Automatic events can be corrected by tapping it.
window._evMeters=window._evMeters||{};
function meterBadge(ev,fn,vid){
  if(ev.type!=='engine'||!ev.meter) return '';
  window._evMeters[ev.time]=ev.meter;
  const m=ev.meter, ok=!!m.v;
  const click=ev.manual?'':` onclick="editEngineReading('${fn}','${ev.time}',this,${vid?`'${vid}'`:'null'},'${esc(evId(ev)).replace(/'/g,"&#39;")}')"`;
  return `<span class="ev-meter ${ok?'ev-meter-ok':'ev-meter-est'}${ev.manual?'':' ev-meter-tap'}" title="${esc(t(ok?'meterVerified':'meterEstimated'))}"${click}>⏱ ${nf((+m.h),1)}${ok?' ✓':' ~'}</span>`;
}
// Stationary stretch: tap to name the place ("Moored at Durgerdam"). Names are kept and reused
// for every later stretch within ~150 m, in every log.
const PLACE_START_KEYS=['anchorDropped','mooredStart','stationaryStart'];
function placeButton(ev,fn,vid){
  if(ev.type!=='anchor'||!PLACE_START_KEYS.includes(ev.detailKey)||ev.lat==null||ev.lon==null) return '';
  const label=ev.place?('📍 '+esc(ev.place)):('📍 +');
  const tip=ev.placeAuto?t('placeAutoHint'):t('placeNameThis');
  return `<span class="ev-meter ev-meter-tap ev-place${ev.place?' ev-meter-ok':''}" title="${esc(tip)}" onclick="editPlace(this,${ev.lat},${ev.lon},'${esc(ev.place||'').replace(/'/g,"&#39;")}',${ev.placeId?`'${ev.placeId}'`:'null'},'${fn}',${vid?`'${vid}'`:'null'})">${label}</span>`;
}
function editPlace(btn,lat,lon,current,placeId,fn,voyageId){
  const item=btn.closest('.ev-item');
  let next=item.nextElementSibling;
  if(next&&next.classList.contains('ev-note-editor')){next.remove();return;}
  const ed=document.createElement('div');
  ed.className='ev-note-editor ev-engine-editor';
  const lab=document.createElement('label');
  lab.className='eng-field-label ev-engine-label'; lab.textContent='📍 '+t('placeName');
  const inp=document.createElement('input');
  inp.type='text'; inp.className='ev-note-input'; inp.value=current||''; inp.placeholder=t('placeNameHint'); inp.maxLength=100;
  const save=async(remove)=>{
    toast('Saving…','info',10000);
    try{
      const r=await fetch(API_BASE+'/api/places',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({action:'set',lat,lon,id:placeId||undefined,name:remove?'':inp.value})});
      if(!r.ok){toast('Error '+r.status,'err');return;}
      toast(t('placeSaved')+' ✓','ok',2000);
      if(voyageId) viewVoyage(voyageId); else viewFile(fn);
    }catch(e){toast('Error: '+e.message,'err',8000);}
  };
  inp.onkeydown=e=>{if(e.key==='Enter')save(false);};
  const sb=document.createElement('span');
  sb.className='btn btn-sm btn-blue'; sb.textContent='✓'; sb.onclick=()=>save(false);
  ed.appendChild(lab); ed.appendChild(inp); ed.appendChild(sb);
  if(placeId){
    const rb=document.createElement('span');
    rb.className='btn btn-sm'; rb.textContent='✕ '+t('placeRemove'); rb.onclick=()=>save(true);
    ed.appendChild(rb);
  }
  item.after(ed);
  inp.focus();
}
function evEditButton(ev,fn,vid){
  const det=esc(evId(ev)).replace(/'/g,"&#39;");
  if(ev.type==='engine'&&ev.meter&&!ev.manual)
    return `<span class="ev-note-btn" onclick="editEngineReading('${fn}','${ev.time}',this,${vid?`'${vid}'`:'null'},'${det}')" title="${t('evNoteEdit')}">✏️</span>`;
  return `<span class="ev-note-btn" onclick="editNote('${fn}','${ev.type}','${ev.time}',this,${vid?`'${vid}'`:'null'},'${det}')" title="${t('evNoteEdit')}">✏️</span>`;
}

const WMO_ICONS={0:'☀️',1:'🌤',2:'⛅',3:'☁️',45:'🌫',48:'🌫',51:'🌦',53:'🌧',55:'🌧',56:'🌧',57:'🌧',61:'🌧',63:'🌧',65:'🌧',66:'🌧',67:'🌧',71:'🌨',73:'🌨',75:'🌨',77:'🌨',80:'🌦',81:'🌧',82:'⛈',85:'🌨',86:'🌨',95:'⛈',96:'⛈',99:'⛈'};
function wmo(c){return [WMO_ICONS[c]||'❓', t('wmo'+c)||('Code '+c)];}

const EVT_ICONS={engine:'⚙️',course:'🧭',wind:'💨',battery:'🔋',hazard:'⚠️',sighting:'🐬',vhf:'📻',dsc:'📡',note:'📝',custom:'📌',anchor:'⚓',harbor:'🏁',sailchange:'⛵'};
function evIcon(ev){
  if(ev.type==='anchor'&&ev.anchorKind==='moored') return '🔗';
  if(ev.type==='anchor'&&ev.anchorKind==='stationary') return '⏸️';
  if(ev.type==='engine'){
    if(ev.engineState==='on') return '▶️';
    if(ev.engineState==='off') return '⏹️';
  }
  return EVT_ICONS[ev.type]||'📌';
}

// ── Helpers ───────────────────────────────────────
/** Base URL for all API calls (same origin as the web UI). */
const API_BASE=window.location.origin; // e.g. http://openplotter.local:3033
// ── JSON parsing worker (off-loads big responses from main thread) ──
let _worker=null, _workerSeq=0;
const _workerCallbacks={};
function getWorker(){
  if(_worker) return _worker;
  try{
    _worker=new Worker('/parse-worker.js');
    _worker.onmessage=e=>{
      const cb=_workerCallbacks[e.data.id];
      if(!cb) return;
      delete _workerCallbacks[e.data.id];
      if(e.data.error) cb.reject(new Error(e.data.error));
      else cb.resolve(e.data.data);
    };
    _worker.onerror=()=>_worker=null;
  }catch(e){ /* Worker not available — fall back to main thread */ }
  return _worker;
}
function parseJsonOffthread(text){
  // Only worth the worker round-trip for large payloads
  if(text.length<50000) return Promise.resolve(JSON.parse(text));
  const w=getWorker();
  if(!w) return Promise.resolve(JSON.parse(text));
  return new Promise((resolve,reject)=>{
    const id=++_workerSeq;
    _workerCallbacks[id]={resolve,reject};
    w.postMessage({id,text});
  });
}

async function api(e){
  const r=await fetch(API_BASE+e);
  if(!r.ok){const txt=await r.text().catch(()=>'');throw new Error(`${r.status}: ${txt.substring(0,120)}`);}
  const ct=r.headers.get('content-type')||'';
  if(!ct.includes('json')&&!ct.includes('octet')){const txt=await r.text().catch(()=>'');throw new Error(t('noJson')+': '+txt.substring(0,100));}
  // Use worker for big responses (stats with track data etc.)
  const text=await r.text();
  return parseJsonOffthread(text);
}
const fmtSize=b=>b<1024?b+' B':b<1048576?nf((b/1024),1)+' KB':nf((b/1048576),1)+' MB';
const esc=s=>s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
/* ── Preferences ─────────────────────────────────── */
const PREF_DEFAULTS={
  lang:'en', langSet:false, tz:'local', tzCustom:'', theme:'dark',
  speedUnit:'kn', distUnit:'nm', depthUnit:'m', tempUnit:'C', windUnit:'kn', pressUnit:'hPa',
  seaMap:true, mapHeight:'45vh', logLines:50, autoRefreshSec:3, compact:false,
  gpxAis:false, gpxEvents:true, dlRaw:false, polarStrict:false
};
let P=Object.assign({},PREF_DEFAULTS);
function loadPrefs(){try{const s=localStorage.getItem('nmea-prefs');if(s)P=Object.assign({},PREF_DEFAULTS,JSON.parse(s));}catch(e){}}
function savePrefs(){try{localStorage.setItem('nmea-prefs',JSON.stringify(P));}catch(e){}}
loadPrefs();

/* ── Unit conversion ──────────────────────────────── */
/* ── Number formatting: follows the language (decimal comma in Dutch) ── */
function numLocale(){ return (typeof T==='object'&&T&&T._locale)||curLang||'en'; }
let _decSepFor=null,_decSep='.';
function decSep(){
  const loc=numLocale();
  if(_decSepFor!==loc){
    _decSepFor=loc;
    try{ const p=new Intl.NumberFormat(loc).formatToParts(1.1).find(x=>x.type==='decimal'); _decSep=p?p.value:'.'; }catch(e){ _decSep='.'; }
  }
  return _decSep;
}
/** A number with a fixed number of decimals, written the way the chosen language writes it. */
function nf(v,d){
  const n=+v;
  if(v===null||v===undefined||v===''||!isFinite(n)) return '—';
  const s=n.toFixed(d===undefined?1:d);
  return decSep()==='.'?s:s.replace('.',decSep());
}
/** Same for a value that is shown as it is: numbers keep their own decimals, other text is left alone. */
function nfAuto(v){
  if(decSep()==='.') return v;
  if(typeof v==='number'&&isFinite(v)) return String(v).replace('.',decSep());
  if(typeof v==='string'&&/^[+-]?\d+\.\d+$/.test(v)) return v.replace('.',decSep());
  return v;
}

function cvtSpeed(kn){
  if(kn===null||kn===undefined)return null;
  if(P.speedUnit==='kmh')return Math.round(kn*1.852*100)/100;
  if(P.speedUnit==='ms')return Math.round(kn*0.514444*100)/100;
  return kn;
}
function cvtDist(nm){
  if(nm===null||nm===undefined)return null;
  if(P.distUnit==='km')return Math.round(nm*1.852*100)/100;
  return nm;
}
function cvtDepth(m){
  if(m===null||m===undefined)return null;
  if(P.depthUnit==='ft')return Math.round(m*3.28084*10)/10;
  if(P.depthUnit==='fathom')return Math.round(m/1.8288*10)/10;
  return m;
}
function cvtTemp(c){
  if(c===null||c===undefined)return null;
  if(P.tempUnit==='F')return Math.round((c*9/5+32)*10)/10;
  return c;
}
function cvtWind(kn){
  if(kn===null||kn===undefined)return null;
  if(P.windUnit==='ms')return Math.round(kn*0.514444*10)/10;
  if(P.windUnit==='bft'){
    const b=[1,3,6,10,16,21,27,33,40,47,55,63];
    for(let i=b.length-1;i>=0;i--){if(kn>=b[i])return i+1;}
    return 0;
  }
  return kn;
}
function cvtPress(hpa){
  if(hpa===null||hpa===undefined)return null;
  if(P.pressUnit==='inHg')return Math.round(hpa/33.8639*100)/100;
  return hpa; // hPa and mbar are identical
}
function uSpeed(){return P.speedUnit==='kmh'?'km/h':P.speedUnit==='ms'?'m/s':'kn';}
function uDist(){return P.distUnit==='km'?'km':'nm';}
function uDepth(){return P.depthUnit==='ft'?'ft':P.depthUnit==='fathom'?'fm':'m';}
function uTemp(){return P.tempUnit==='F'?'°F':'°C';}
function uWind(){return P.windUnit==='ms'?'m/s':P.windUnit==='bft'?'Bft':'kn';}
function uPress(){return P.pressUnit==='inHg'?'inHg':'hPa';}

/* ── Time formatting ──────────────────────────────── */
function fmtTime(iso){
  if(!iso)return'—';
  if(P.tz==='utc') return iso.substring(0,10)+' '+iso.substring(11,16)+'Z';
  if(P.tz==='custom'&&P.tzCustom){
    try{return new Date(iso).toLocaleString([],{timeZone:P.tzCustom,hour:'2-digit',minute:'2-digit',year:'numeric',month:'short',day:'numeric'});}catch(e){}
  }
  const d=new Date(iso);return d.toLocaleDateString()+' '+d.toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});
}
function fmtHM(iso){
  if(!iso)return'—';
  if(P.tz==='utc') return iso.substring(11,16)+'Z';
  if(P.tz==='custom'&&P.tzCustom){
    try{return new Date(iso).toLocaleTimeString([],{timeZone:P.tzCustom,hour:'2-digit',minute:'2-digit'});}catch(e){}
  }
  return new Date(iso).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});
}
function fmtDur(h){if(h===null||h===undefined)return'—';const hr=Math.floor(h),m=Math.round((h-hr)*60);return hr+t('durH')+'\u2009'+(m<10?'0':'')+m+t('durM');}

// Pre-compiled regex for colorize (avoid re-creating on every line)
const RE_TS=/^(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/;
const RE_AIS=/AIVD[MO]/;
const RE_GPS=/\$..(?:GGA|RMC|GLL|VTG)/;
const RE_DEPTH=/\$..DB[TKS]|\$..DPT/;
const RE_WIND=/\$..(?:MWV|MWD|VWR)/;
const RE_HDG=/\$..HD[GMT]/;
const RE_DSC=/\$CDDSC/;
const RE_TAG=/([!$][A-Z]{5})/;

function colorize(l){
  let h=esc(l);
  h=h.replace(RE_TS,'<span class="ts">$1</span>');
  if(RE_AIS.test(l))return h.replace(RE_TAG,'<span class="ais">$1</span>');
  if(RE_DSC.test(l))return h.replace(RE_TAG,'<span class="dsc-line">$1</span>');
  if(RE_GPS.test(l))return h.replace(RE_TAG,'<span class="gps">$1</span>');
  if(RE_DEPTH.test(l))return h.replace(RE_TAG,'<span class="depth">$1</span>');
  if(RE_WIND.test(l))return h.replace(RE_TAG,'<span class="wind">$1</span>');
  if(RE_HDG.test(l))return h.replace(RE_TAG,'<span class="hdg">$1</span>');
  return h;
}

// Debounce helper
function debounce(fn,ms){let t;return(...a)=>{clearTimeout(t);t=setTimeout(()=>fn(...a),ms);};}

// Loading guard
let _loading=false;
async function guard(fn){if(_loading)return;_loading=true;try{await fn();}finally{_loading=false;}}

async function loadChips(){
  try{
    const s=await api('/api/stats');
    // Set configurable title
    if(s.displayTitle){document.getElementById('app-title').textContent=s.displayTitle;}
    activeLogFile=s.currentLogFile||null;
    activeIsLive=!!s.isLive;
    // USB log-directory fallback warning — the configured path (e.g. a USB
    // stick) was unreachable at plugin start, so it's writing to the
    // internal default instead. Surfaced persistently so it isn't missed.
    let usbBar=document.getElementById('usb-fallback-bar');
    if(s.usbFallbackActive){
      if(!usbBar){
        usbBar=document.createElement('div');
        usbBar.id='usb-fallback-bar';
        usbBar.className='offline-bar';
        usbBar.style.background='var(--maint-due-bg)';
        usbBar.style.color='var(--maint-due-text)';
        document.body.insertBefore(usbBar,document.body.firstChild);
      }
      usbBar.textContent='⚠ '+(t('usbFallbackWarning')||'Configured log directory unavailable (USB stick not detected) — logging to internal storage instead. Restart the plugin once the stick is reconnected.');
      usbBar.style.display='';
    } else if(usbBar){
      usbBar.style.display='none';
    }
    // Input source badge
    const badge=document.getElementById('input-badge');
    if(badge&&s.inputSource){
      if(s.inputSource==='signalk'){badge.textContent='SignalK';badge.className='input-badge sk';badge.style.display='';}
      else{badge.textContent='0183';badge.className='input-badge';badge.style.display='';}
    }
    const e=Object.entries(s.sentenceStats||{}).sort((a,b)=>b[1]-a[1]);
    const html=e.length?e.map(([k,c])=>`<span class="chip">${k} <b>${c.toLocaleString(numLocale())}</b></span>`).join('')
      :`<span class="chip">${t('waitingData')}</span>`;
    // Top chips: visible in list view
    const top=document.getElementById('chips');
    top.innerHTML=html;
    top.style.display=currentView&&currentView.type==='detail'?'none':'';
    // Detail chips: above NMEA stream in detail view
    const det=document.getElementById('detail-chips');
    if(det) det.innerHTML=html;
  }catch(e){console.error(e);}
}

/* ════════════════════════════════════════════════════
   FILE LIST + VOYAGES (tabbed)
   ════════════════════════════════════════════════════ */
let activeTab='logs';
let showIdleDays=false;   // days with only ambient sensor data stay out of the list unless asked

const MAIN_TABS=[
  {key:'logs',label:()=>t('logs'),go:()=>showList()},
  {key:'voyages',label:()=>t('voyages'),go:()=>showList()},
  {key:'engine',label:()=>t('engineTab'),go:()=>showEngine()},
  {key:'power',label:()=>t('powerTab'),go:()=>showPower()},
  {key:'crew',label:()=>t('crewTab'),go:()=>showCrew()},
  {key:'settings',label:()=>t('settings'),go:()=>showSettings(),service:true}
];

function renderTabs(){
  const cur=MAIN_TABS.find(x=>x.key===activeTab)||MAIN_TABS[0];
  // Wide screens: the tab bar. Narrow screens: it is hidden (CSS) and the menu button in the
  // header takes over, with the name of the current section shown here instead.
  return `<div class="tabs" role="navigation">${MAIN_TABS.map(x=>`<div class="tab${x.service?' tab-end':''}${x.key===activeTab?' active':''}" onclick="goMainTab('${x.key}')">${esc(x.label())}</div>`).join('')}</div><div class="tab-current">${esc(cur.label())}</div>`;
}

function goMainTab(key){
  const tab=MAIN_TABS.find(x=>x.key===key);
  if(tab){ activeTab=tab.key; tab.go(); }
}

/* Main menu (narrow screens): dropdown under the ☰ button in the header */
let mainMenuOpen=false;
function toggleMainMenu(){ mainMenuOpen?closeMainMenu():openMainMenu(); }
function openMainMenu(){
  closeMainMenu();
  const btn=document.getElementById('menu-btn'); if(!btn) return;
  const r=btn.getBoundingClientRect();
  const nav=document.createElement('nav');
  nav.id='main-menu'; nav.className='main-menu';
  nav.style.top=Math.round(r.bottom+6)+'px';
  nav.style.right=Math.max(8,Math.round(window.innerWidth-r.right))+'px';
  nav.innerHTML=MAIN_TABS.map(x=>`<button type="button" class="main-menu-item${x.service?' sep':''}${x.key===activeTab?' active':''}" data-k="${x.key}"${x.key===activeTab?' aria-current="page"':''}>${esc(x.label())}</button>`).join('');
  const scrim=document.createElement('div'); scrim.id='main-menu-scrim'; scrim.className='main-menu-scrim';
  scrim.addEventListener('click',()=>closeMainMenu());
  document.body.appendChild(scrim); document.body.appendChild(nav);
  nav.querySelectorAll('.main-menu-item').forEach(b=>b.addEventListener('click',()=>{
    const tab=MAIN_TABS.find(x=>x.key===b.dataset.k);
    closeMainMenu(true);
    if(tab){ activeTab=tab.key; tab.go(); }
  }));
  btn.setAttribute('aria-expanded','true'); mainMenuOpen=true;
  document.addEventListener('keydown',mainMenuKey);
  const act=nav.querySelector('.active')||nav.querySelector('.main-menu-item'); if(act) act.focus();
}
function mainMenuKey(e){
  if(e.key==='Escape'){ closeMainMenu(); return; }
  const items=[...document.querySelectorAll('#main-menu .main-menu-item')]; if(!items.length) return;
  const i=items.indexOf(document.activeElement);
  if(e.key==='ArrowDown'){ e.preventDefault(); items[(i+1)%items.length].focus(); }
  else if(e.key==='ArrowUp'){ e.preventDefault(); items[(i-1+items.length)%items.length].focus(); }
  else if(e.key==='Tab'){ closeMainMenu(); }
}
function closeMainMenu(noFocus){
  const nav=document.getElementById('main-menu'), sc=document.getElementById('main-menu-scrim');
  if(nav) nav.remove(); if(sc) sc.remove();
  document.removeEventListener('keydown',mainMenuKey);
  const btn=document.getElementById('menu-btn');
  if(btn){ btn.setAttribute('aria-expanded','false'); if(noFocus!==true&&mainMenuOpen) btn.focus(); }
  mainMenuOpen=false;
}
window.addEventListener('resize',()=>{ if(mainMenuOpen) closeMainMenu(true); });

// View cache: stores rendered HTML for instant back-navigation
const viewCache={};

/** Render the main list view (logs, voyages, or season depending on active tab). */
async function showList(){
  stopAuto();destroyMap();
  currentView={type:'list'};
  if(!_fromPop) history.pushState({type:'list',tab:activeTab},'','#list');
  const el=document.getElementById('app');
  const cacheKey='list:'+activeTab;

  // Show cached content instantly if available
  if(viewCache[cacheKey]){
    el.innerHTML=viewCache[cacheKey];
  } else {
    el.innerHTML=renderTabs()+`<div class="loading">${t('loading')}</div>`;
  }

  // Refresh in background
  try{
    let h;
    if(activeTab==='voyages'){
      const [voyages,files]=await Promise.all([api('/api/voyages'),api('/api/logs')]);
      h=renderTabs();
      if(voyages.length){
        for(const v of voyages){
          h+=`<div class="v-card" onclick="viewVoyage('${v.id}')">
            <div class="v-name">${esc(v.name)}</div>
            <div class="v-meta">${v.logs.length} ${t('voyageDays')} · ${v.logs.map(f=>f.replace('nmea0183_','').replace('.log','').replace(/_part\d+/,'')).join(', ')}</div>
          </div>`;
        }
      }
      h+=`<div class="btn-row">
        <span class="btn btn-blue" onclick="showCreateVoyage()">+ ${t('newVoyage')}</span>
        <span class="btn" onclick="autoDetectVoyages()">🔍 Auto-detect</span>
      </div>`;
    } else {
      const allFiles=await api('/api/logs');
      calFiles=allFiles;
      h=renderTabs()+renderLogFiles();
      // Season overview (non-blocking — show list first, append season)
      const yr=new Date().getFullYear();
      const loadSeason=(tries)=>api('/api/season/'+yr).then(season=>{
        if(season&&season.sailingDays>0&&currentView&&currentView.type==='list'){
          const seasonHtml=`<div class="card season-card">
            <div class="season-title">${t('season')} ${yr}</div>
            <div class="season-grid">
              <div><div class="season-val">${season.sailingDays}</div><div class="season-label">${t('sailingDays')}</div></div>
              <div><div class="season-val">${nf(cvtDist(season.totalDistanceNm),1)}</div><div class="season-label">${uDist()}</div></div>
              <div><div class="season-val">${fmtDur(season.totalEngineHours)}</div><div class="season-label">${t('totalEngine')}</div></div>
            </div>
          </div>`;
          const existing=document.querySelector('.season-card');
          if(existing) existing.outerHTML=seasonHtml;
          else el.insertAdjacentHTML('beforeend',seasonHtml);
          // Update cache with season
          viewCache[cacheKey]=el.innerHTML;
        }
        // The totals are partial while the server is still building caches for older logs: ask again.
        if(season&&season.complete===false&&tries<30){
          setTimeout(()=>{ if(currentView&&currentView.type==='list') loadSeason(tries+1); },8000);
        }
      }).catch(()=>{});
      loadSeason(0);
    }
    // Only update DOM if still on list view
    if(currentView&&currentView.type==='list'){
      el.innerHTML=h;
      viewCache[cacheKey]=h;
    }
  }catch(e){
    if(currentView&&currentView.type==='list'){
      el.innerHTML=renderTabs()+`<div class="card"><div class="empty">${t('errorPrefix')}: ${esc(e.message)}</div></div>`;
    }
  }
  loadChips();
}

async function showCreateVoyage(){
  const el=document.getElementById('app');
  el.innerHTML=renderTabs()+`<div class="loading">${t('loading')}</div>`;
  const files=await api('/api/logs');
  let h=renderTabs();
  h+=`<div class="card"><div class="card-title">${t('newVoyage')}</div><div class="v-create">
    <input type="text" id="v-name" placeholder="${t('voyageName')}">
    <div class="meta-text">${t('voyageSelectLogs')}</div>
    <div class="v-log-select" id="v-logs">`;
  for(const f of files){
    h+=`<label class="v-log-row"><input type="checkbox" value="${f.name}"><span class="v-log-date">${f.date}</span><span class="v-log-size">${fmtSize(f.size)}</span></label>`;
  }
  h+=`</div>
    <div class="btn-row">
      <span class="btn btn-blue" onclick="doCreateVoyage()">${t('voyageCreate')}</span>
      <span class="btn" onclick="activeTab='voyages';showList()">${t('evCancel')}</span>
    </div>
  </div></div>`;
  el.innerHTML=h;
  document.getElementById('v-name').focus();
}

async function autoDetectVoyages(){
  toast('Detecting…','info',10000);
  try{
    const suggestions=await api('/api/voyages/auto-detect');
    if(!suggestions.length){toast('No multi-day trips found','info',3000);return;}
    for(const s of suggestions){
      const name=s.suggestedName;
      await postApi('/api/voyages',{action:'create',name,logs:s.logs});
    }
    toast(suggestions.length+' voyage(s) created ✓','ok',3000);
    showList();
  }catch(e){toast('Error: '+e.message,'err',8000);}
}

async function doCreateVoyage(){
  const name=document.getElementById('v-name').value.trim();
  const checks=document.querySelectorAll('#v-logs input[type=checkbox]:checked');
  const logs=Array.from(checks).map(c=>c.value);
  if(!logs.length){toast(t('voyageNoLogs'),'err');return;}
  const vName=name||logs.map(f=>f.replace('nmea0183_','').replace('.log','').replace(/_part\d+/,'')).join(' → ');
  toast('Creating…','info',10000);
  try{
    await postApi('/api/voyages',{action:'create',name:vName,logs});
    toast('Voyage created ✓','ok',2000);
    activeTab='voyages';
    showList();
  }catch(e){toast('Error: '+e.message,'err',8000);}
}


/* ════════════════════════════════════════════════════
   LOG FILES PAGE: latest days + calendar filter
   ════════════════════════════════════════════════════ */
let calFiles=[];          // last /api/logs answer (calendar and list re-render from it)
let calYear=null, calMonth=null;   // month shown (0-11)
let showAllLogs=false;

const LOG_ROWS=6;   // recent days in the overview; sized to line up with the calendar on desktop

function logDayGroups(files){
  const m=new Map();
  for(const f of files){ if(!m.has(f.date)) m.set(f.date,[]); m.get(f.date).push(f); }
  return [...m.entries()].map(([date,fs])=>({date,files:fs}));
}

function logMetaHtml(fs){
  let nm=null,dur=null,size=0,gz=false;
  for(const f of fs){
    const m=f.meta||{};
    if(m.distanceNm!=null) nm=(nm||0)+m.distanceNm;
    if(m.durationHours!=null) dur=(dur||0)+m.durationHours;
    size+=f.size||0; if(f.gz) gz=true;
  }
  const parts=[];
  if(nm!=null){ const d=cvtDist(nm); parts.push(nf(d,1)+' '+uDist()); }
  if(dur!=null) parts.push(fmtDur(dur));
  parts.push(fmtSize(size)+(gz?'<span class="gz-badge" title="Compressed on disk; download size will be larger">gz</span>':''));
  return `<span class="lr-meta">${parts.map(x=>`<span>${x}</span>`).join('')}</span>`;
}

function logRowBadges(f){
  const isLive=activeIsLive&&f.name===activeLogFile;
  return (isLive?'<span class="live">LIVE</span>':'')
    +(f.duplicate?'<span class="dup-badge">'+t('duplicate')+'</span>':'')
    +(f.activity==='sensor'?'<span class="idle-badge">'+t('idleDay')+'</span>':'');
}

function logRowsHtml(files){
  let h='<div class="log-list">';
  for(const g of logDayGroups(files)){
    if(g.files.length===1){
      const f=g.files[0];
      h+=`<button type="button" class="log-row" onclick="viewFile('${f.name}')"><span class="lr-main"><span class="lr-date">${g.date}</span>${logRowBadges(f)}</span>${logMetaHtml(g.files)}<span class="lr-go" aria-hidden="true">›</span></button>`;
    }else{
      const fs=g.files.slice().sort((a,b)=>((a.meta&&a.meta.start)||a.name).localeCompare((b.meta&&b.meta.start)||b.name));
      h+=`<div class="log-day"><button type="button" class="log-row" aria-expanded="false" onclick="toggleLogDay(this)"><span class="lr-main"><span class="lr-date">${g.date}</span><span class="lr-badge">${esc(t('filesCount',fs.length))}</span></span>${logMetaHtml(fs)}<span class="lr-go" aria-hidden="true">›</span></button><div class="log-subs" hidden>`;
      fs.forEach((f,i)=>{
        const m=f.meta||{};
        const span=(m.start&&m.end)?' · '+fmtHM(m.start)+' – '+fmtHM(m.end):'';
        h+=`<button type="button" class="log-row sub" onclick="viewFile('${f.name}')"><span class="lr-main"><span class="lr-date">${esc(t('partN',i+1))}${span}</span>${logRowBadges(f)}</span>${logMetaHtml([f])}<span class="lr-go" aria-hidden="true">›</span></button>`;
      });
      h+='</div></div>';
    }
  }
  return h+'</div>';
}

function toggleLogDay(btn){
  const open=btn.getAttribute('aria-expanded')!=='true';
  btn.setAttribute('aria-expanded',open?'true':'false');
  const subs=btn.nextElementSibling; if(subs) subs.hidden=!open;
}

function renderLogFiles(){
  const all=calFiles;
  const idleCount=all.filter(f=>f.activity==='sensor').length;
  const files=showIdleDays?all:all.filter(f=>f.activity!=='sensor');
  if(!files.length&&!idleCount) return `<div class="card"><div class="empty">${t('noLogs')}</div></div>`;
  const links=[];
  if(idleCount) links.push(`<a class="flink" onclick="showIdleDays=!showIdleDays;showList()">${showIdleDays?t('idleDaysHide'):t('idleDaysShow',idleCount)}</a>`);
  links.push(showAllLogs
    ? `<a class="flink" onclick="showAllLogs=false;showList()">${t('showRecentOnly')}</a>`
    : `<a class="flink" onclick="showAllLogs=true;showList()">${t('showAllFiles')}</a>`);
  const foot=`<div class="card-foot">${links.join('')}</div>`;
  if(showAllLogs){
    return `<div class="card list-card"><div class="card-title">${t('allLogs')}</div>${logRowsHtml(files)}${foot}</div>`;
  }
  const groups=logDayGroups(files);
  const recentDates=new Set(groups.slice(0,LOG_ROWS).map(g=>g.date));
  const shown=files.filter(f=>recentDates.has(f.date));
  if(calYear===null&&files.length){
    const ref=(groups[LOG_ROWS]?groups[LOG_ROWS].date:groups[0].date);
    calYear=+ref.slice(0,4); calMonth=+ref.slice(5,7)-1;
  }
  let h='<div class="logs-grid">';
  h+=`<div class="card list-card"><div class="card-title">${t('recentLogs')}</div>${logRowsHtml(shown)}${foot}</div>`;
  if(files.length) h+=`<div class="card" id="cal-card" role="region" aria-label="${esc(t('olderLogs'))}"><div class="card-body cal-body" id="cal">${calendarHtml()}</div></div>`;
  return h+'</div>';
}

function calDays(){
  // date (YYYY-MM-DD) -> {files, active}; a day without activity is not selectable
  const m={};
  for(const f of calFiles){
    const d=m[f.date]||(m[f.date]={files:[],active:false});
    d.files.push(f);
    if(f.activity!=='sensor') d.active=true;
  }
  return m;
}

function calendarHtml(){
  const days=calDays();
  const dates=Object.keys(days).sort();
  const minY=+dates[0].slice(0,4), maxY=+dates[dates.length-1].slice(0,4);
  const minM=+dates[0].slice(5,7)-1, maxM=+dates[dates.length-1].slice(5,7)-1;
  const loc=numLocale();
  const monthName=(y,m)=>new Intl.DateTimeFormat(loc,{month:'long',timeZone:'UTC'}).format(new Date(Date.UTC(y,m,1)));
  const atStart=(calYear*12+calMonth)<=(minY*12+minM), atEnd=(calYear*12+calMonth)>=(maxY*12+maxM);
  let h=`<div class="cal-nav">
    <button class="cal-btn" onclick="calNav(-1)" aria-label="${esc(t('prevMonth'))}" ${atStart?'aria-disabled="true"':''}>‹</button>
    <select class="cal-sel" aria-label="${esc(t('monthLabel'))}" onchange="calSet(calYear,+this.value)">`;
  const m0=calYear===minY?minM:0, m1=calYear===maxY?maxM:11;
  for(let m=m0;m<=m1;m++) h+=`<option value="${m}"${m===calMonth?' selected':''}>${esc(monthName(calYear,m))}</option>`;
  h+=`</select><select class="cal-sel" aria-label="${esc(t('yearLabel'))}" onchange="calSet(+this.value,calMonth)">`;
  for(let y=maxY;y>=minY;y--) h+=`<option value="${y}"${y===calYear?' selected':''}>${y}</option>`;
  h+=`</select><button class="cal-btn" onclick="calNav(1)" aria-label="${esc(t('nextMonth'))}" ${atEnd?'aria-disabled="true"':''}>›</button></div>`;
  h+='<div class="cal-grid" role="grid" onkeydown="calKey(event)">';
  for(let i=0;i<7;i++){
    h+=`<div class="cal-wd" role="columnheader">${esc(new Intl.DateTimeFormat(loc,{weekday:'short',timeZone:'UTC'}).format(new Date(Date.UTC(2024,0,1+i))))}</div>`;
  }
  const first=(new Date(Date.UTC(calYear,calMonth,1)).getUTCDay()+6)%7;   // week starts on Monday
  const n=new Date(Date.UTC(calYear,calMonth+1,0)).getUTCDate();
  for(let i=0;i<first;i++) h+='<div></div>';
  for(let d=1;d<=n;d++){
    const key=calYear+'-'+String(calMonth+1).padStart(2,'0')+'-'+String(d).padStart(2,'0');
    const info=days[key];
    const label=d+' '+monthName(calYear,calMonth)+' '+calYear+', '+(info&&info.active?t('dayWithLog'):t('dayNoLog'));
    if(info&&info.active){
      const cnt=info.files.length;
      let nm=null;
      for(const f of info.files){ const v=f.meta&&f.meta.distanceNm; if(v!=null) nm=(nm||0)+v; }
      const dist=nm==null?null:cvtDist(nm);
      const distTxt=dist==null?'':nf(dist,dist<10?1:0);
      const sub=dist==null
        ? (cnt>1?`<span class="cal-sub">×${cnt}</span>`:'<i class="cal-dot"></i>')
        : `<span class="cal-sub">${distTxt}${cnt>1?'<small>×'+cnt+'</small>':''}</span>`;
      const lab=label+(dist!=null?', '+distTxt+' '+uDist():'')+(cnt>1?', '+t('filesCount',cnt):'');
      h+=`<button class="cal-day on" data-d="${d}" aria-label="${esc(lab)}" onclick="calPick('${key}')">${d}${sub}</button>`;
    }else{
      h+=`<button class="cal-day off" data-d="${d}" aria-label="${esc(label)}" aria-disabled="true">${d}</button>`;
    }
  }
  h+='</div>';
  h+=`<div class="cal-legend"><span><i class="cal-sw on"></i>${t('legendLog')}</span><span><i class="cal-sw off"></i>${t('legendNone')}</span></div><div class="cal-legend cal-legend-note">${esc(t('legendDist',uDist()))}</div>`;
  return h;
}

let calAnim=0;   // -1 = came from the left (previous month), 1 = came from the right (next month)
function calRefresh(){
  const el=document.getElementById('cal'); if(!el) return;
  el.innerHTML=calendarHtml();
  if(calAnim){
    const g=el.querySelector('.cal-grid');
    if(g) g.classList.add(calAnim>0?'cal-in-next':'cal-in-prev');
    calAnim=0;
  }
}
function calSet(y,m){ calYear=y; calMonth=m; calRefresh(); }
function calNav(dm){
  let m=calMonth+dm, y=calYear;
  if(m<0){m=11;y--;} else if(m>11){m=0;y++;}
  const dates=Object.keys(calDays()).sort();
  const lo=+dates[0].slice(0,4)*12+ +dates[0].slice(5,7)-1, hi=+dates[dates.length-1].slice(0,4)*12+ +dates[dates.length-1].slice(5,7)-1;
  if(y*12+m<lo||y*12+m>hi) return;
  calAnim=dm;
  calSet(y,m);
}
function calPick(key){
  const info=calDays()[key];
  if(!info) return;
  if(info.files.length===1){ viewFile(info.files[0].name); return; }
  openDaySheet(key);
}

function dayFileRow(f,idx){
  const m=f.meta||{};
  const parts=[];
  if(m.distanceNm!=null) parts.push(nf(cvtDist(m.distanceNm),1)+' '+uDist());
  if(m.engineHours>0) parts.push(fmtDur(m.engineHours)+' '+t('engineShort'));
  parts.push(fmtSize(f.size));
  const span=(m.start&&m.end)?fmtHM(m.start)+' – '+fmtHM(m.end):'';
  return `<button class="day-opt" data-fn="${esc(f.name)}"><span class="day-opt-txt"><b>${esc(t('partN',idx+1))}${span?' · '+span:''}</b><span>${esc(parts.join(' · '))}</span></span><span class="day-opt-go" aria-hidden="true">›</span></button>`;
}

let daySheetPrevFocus=null;
function openDaySheet(key){
  closeDaySheet();
  const info=calDays()[key];
  const files=info.files.slice().sort((a,b)=>((a.meta&&a.meta.start)||a.name).localeCompare((b.meta&&b.meta.start)||b.name));
  const title=new Intl.DateTimeFormat(numLocale(),{weekday:'long',day:'numeric',month:'long',year:'numeric',timeZone:'UTC'}).format(new Date(key+'T12:00:00Z'));
  daySheetPrevFocus=document.activeElement;
  const wrap=document.createElement('div');
  wrap.className='day-sheet-wrap'; wrap.id='day-sheet';
  wrap.innerHTML=`<div class="day-scrim"></div><div class="day-sheet" role="dialog" aria-modal="true" aria-label="${esc(t('pickLog'))}">
    <div class="day-grip" aria-hidden="true"></div>
    <div class="day-head"><div class="day-title">${esc(title)}</div><button class="day-close">${esc(t('close'))}</button></div>
    ${files.map(dayFileRow).join('')}</div>`;
  document.body.appendChild(wrap);
  wrap.querySelector('.day-scrim').addEventListener('click',closeDaySheet);
  wrap.querySelector('.day-close').addEventListener('click',closeDaySheet);
  wrap.querySelectorAll('.day-opt').forEach(b=>b.addEventListener('click',()=>{const fn=b.dataset.fn;closeDaySheet(true);viewFile(fn);}));
  document.addEventListener('keydown',daySheetKey);
  const first=wrap.querySelector('.day-opt'); if(first) first.focus();
}
function daySheetKey(e){
  if(e.key==='Escape'){ closeDaySheet(); return; }
  if(e.key!=='Tab') return;
  const items=[...document.querySelectorAll('#day-sheet button')]; if(!items.length) return;
  const i=items.indexOf(document.activeElement);
  if(e.shiftKey&&i<=0){ e.preventDefault(); items[items.length-1].focus(); }
  else if(!e.shiftKey&&i===items.length-1){ e.preventDefault(); items[0].focus(); }
}
function closeDaySheet(noRestore){
  const el=document.getElementById('day-sheet');
  if(!el) return;
  el.remove();
  document.removeEventListener('keydown',daySheetKey);
  if(noRestore!==true&&daySheetPrevFocus&&document.body.contains(daySheetPrevFocus)) daySheetPrevFocus.focus();
  daySheetPrevFocus=null;
}
/* Swipe the calendar sideways to change month (the month menu and arrows keep working) */
(function(){
  let sx=0,sy=0,st=0,track=false;
  document.addEventListener('touchstart',e=>{
    const el=e.target.closest&&e.target.closest('#cal');
    if(!el||e.touches.length!==1||e.target.closest('select')){ track=false; return; }
    sx=e.touches[0].clientX; sy=e.touches[0].clientY; st=Date.now(); track=true;
  },{passive:true});
  document.addEventListener('touchend',e=>{
    if(!track) return; track=false;
    const t0=e.changedTouches[0];
    const dx=t0.clientX-sx, dy=t0.clientY-sy;
    if(Date.now()-st>800||Math.abs(dx)<50||Math.abs(dx)<Math.abs(dy)*1.5) return;
    calNav(dx<0?1:-1);
  },{passive:true});
})();

function calKey(e){
  const step={ArrowLeft:-1,ArrowRight:1,ArrowUp:-7,ArrowDown:7}[e.key];
  if(!step) return;
  const cur=e.target&&e.target.dataset&&+e.target.dataset.d;
  if(!cur) return;
  const next=document.querySelector('.cal-day[data-d="'+(cur+step)+'"]');
  if(next){ e.preventDefault(); next.focus(); }
}

/* ════════════════════════════════════════════════════
   ENGINE TAB
   ════════════════════════════════════════════════════ */
const MAINT_ICONS={oil:'🛢️',gearbox:'⚙️',impeller:'💧',fuel_filter:'⛽',air_filter:'🌬️',zincs:'🔩',antifouling:'🎨',
  underwater_inspect:'🔍',shaft_seal:'🚢',sail_inspect:'⛵',rigging:'🔗',rig_check:'📐',winch_lube:'🧴',
  windlass:'⚓',lines:'🪢',nav_lights:'💡',lifejacket:'🦺',extinguisher:'🧯',flares:'🔥',lifebuoy:'🛟',
  battery:'🔋',electronics:'📡',wiring:'⚡',other:'🔧'};
function maintLabel(type){return t('maint_'+type)||type;}

/** Render the engine/fuel/maintenance tab with live tank data and schedules. */
/* ── Engine started but never stopped ─────────────────────────────
 * The server lists every "engine on" that no "engine off" followed (eng.open). Such a run adds
 * nothing to the hours, so it is shown here, with a field to log the missing stop. When the RPM
 * sensor saw the same run, its end time is proposed. */
function localInputValue(iso){
  if(!iso) return '';
  const d=new Date(iso); if(isNaN(d.getTime())) return '';
  const p=n=>String(n).padStart(2,'0');
  return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+'T'+p(d.getHours())+':'+p(d.getMinutes());
}
function renderOpenEngineRuns(open){
  window._engOpen=open||[];
  if(!open||!open.length) return '';
  let h=`<div class="card eng-open"><div class="card-title">⚠️ ${t('engOpenTitle')}</div>`;
  open.forEach((o,i)=>{
    const when=esc(fmtTime(o.start));
    let msg=o.kind==='doubleOn'?t('engOpenDouble',when,esc(fmtTime(o.until)))
      :(o.recent?t('engOpenRecent',when):t('engOpenNoOff',when));
    if(o.suggestEnd) msg+=' '+t('engOpenCovered',esc(fmtTime(o.suggestEnd)));
    h+=`<div class="eng-open-item${o.recent?' eng-open-recent':''}">
      <div class="eng-open-msg">${msg}</div>
      <div class="eng-open-edit">
        <input type="datetime-local" id="eng-open-t-${i}" value="${localInputValue(o.suggestEnd)}">
        <button class="btn btn-blue" onclick="addOpenEngineOff(${i})">${t('engOpenAdd')}</button>
      </div>
    </div>`;
  });
  return h+'</div>';
}
async function addOpenEngineOff(i){
  const o=(window._engOpen||[])[i]; if(!o) return;
  const v=(document.getElementById('eng-open-t-'+i)||{}).value;
  const when=v?new Date(v):null;
  if(!when||isNaN(when.getTime())){toast(t('engOpenBadTime'),'err',6000);return;}
  const ms=when.getTime();
  if(ms<=new Date(o.start).getTime()||(o.until&&ms>=new Date(o.until).getTime())||ms>Date.now()+60000){toast(t('engOpenBadTime'),'err',6000);return;}
  const logFile=o.logFile||('nmea0183_'+o.start.substring(0,10)+'.log');
  try{
    await postApi('/api/logs/'+encodeURIComponent(logFile)+'/events',{action:'add',type:'engine',detail:'',time:when.toISOString(),engineState:'off'});
    toast(t('engOpenAdded'),'ok',3000);
    showEngine();
  }catch(e){ toast(e.message,'err',8000); }
}

async function showEngine(){
  stopAuto();destroyMap();
  currentView={type:'list'};
  if(!_fromPop) history.pushState({type:'list',tab:'engine'},'','#list');
  const el=document.getElementById('app');
  el.innerHTML=renderTabs()+`<div class="loading">${t('loading')}</div>`;

  let eng;
  try{eng=await api('/api/engine');}catch(e){el.innerHTML=renderTabs()+`<div class="card"><div class="empty">${t('errorPrefix')}: ${esc(e.message)}</div></div>`;return;}

  let h=renderTabs();

  // ── Total hours ──
  h+=`<div class="card eng-hours">
    <div class="eng-hours-val">${nf((eng.totalHours||0),1)}</div>
    <div class="eng-hours-label">${t('engineHoursTotal')}</div>
    <div class="eng-hours-sub">${esc(t(eng.totalVerified?'engineHoursVerified':'engineHoursEstimated'))}${eng.lastVerified?' · '+esc(t('engineLastReading',nf((+eng.lastVerified.hours),1),new Date(eng.lastVerified.time).toLocaleDateString())):''}</div>
  </div>`;

  h+=renderOpenEngineRuns(eng.open);

  // ── Tank level ──
  const cap=eng.config.tankCapacityLiters||0;
  const level=eng.tankLevel;
  if(cap>0||level!==null){
    const pct=level!==null?Math.round(level*100):null;
    const liters=pct!==null&&cap>0?Math.round(cap*level):null;
    const color=pct!==null?(pct>50?'var(--green)':pct>25?'var(--orange)':'var(--red)'):'var(--dim)';
    h+=`<div class="card">
      <div class="card-title">${t('fuelTankLevel')}</div>
      <div class="eng-tank">
        <div class="eng-tank-bar"><div class="eng-tank-fill" style="width:${pct||0}%;background:${color}"></div></div>
        <div class="eng-tank-pct" style="color:${color}">${pct!==null?pct+'%':t('fuelNoSensor')}</div>
      </div>`;
    if(liters!==null) h+=`<div class="eng-tank-detail">${liters}L ${t('of')||'/'} ${cap}L</div>`;
    if(eng.avgConsumption&&liters){
      const rangeH=Math.round(liters/eng.avgConsumption*10)/10;
      h+=`<div class="eng-range"><span>${t('fuelAvgConsumption')}: <b>${nfAuto(eng.avgConsumption)} L/${t('durH')}</b></span><span>${t('fuelRange')}: <b>~${nfAuto(rangeH)} ${t('fuelRangeHours')}</b></span></div>`;
    }
    h+=`</div>`;
  }

  // ── Maintenance schedule ──
  if(eng.schedule&&eng.schedule.length){
    h+=`<div class="card"><div class="card-title">${t('maintenanceSchedule')}</div>`;
    for(const s of eng.schedule){
      const icon=MAINT_ICONS[s.type]||'🔧';
      const last=eng.maintenance.filter(m=>m.type===s.type).sort((a,b)=>b.hours-a.hours)[0];
      const lastH=last?last.hours:0;
      const lastDate=last?last.date:null;
      const sinceH=Math.round((eng.totalHours-lastH)*10)/10;

      if(s.intervalHours>0){
        const nextH=lastH+s.intervalHours;
        const rawPct=Math.round(sinceH/s.intervalHours*100);
        const pct=Math.max(0,Math.min(100,rawPct));
        const remaining=Math.round((nextH-eng.totalHours)*10)/10;
        const status=remaining<=0?'over':remaining<s.intervalHours*0.15?'due':'ok';
        const badge=status==='over'?`<span class="maint-badge maint-over">${t('maintenanceOverdue')}</span>`
          :status==='due'?`<span class="maint-badge maint-due">${t('maintenanceDue')}</span>`
          :`<span class="maint-badge maint-ok">${t('maintenanceOk')}</span>`;
        const barColor=sinceH<=0?'var(--dim)':status==='over'?'var(--red)':status==='due'?'var(--orange)':'var(--green)';
        const infoSince=Math.max(0,sinceH);
        h+=`<div class="maint-item">
          <span>${icon}</span>
          <div class="maint-label">${maintLabel(s.type)}</div>
          <div class="maint-bar"><div class="maint-bar-fill" style="width:${pct}%;background:${barColor}"></div></div>
          <div class="maint-info">${nfAuto(infoSince)}/${nfAuto(s.intervalHours)}${t('durH')}</div>
          ${badge}
        </div>`;
      } else if(s.intervalMonths>0){
        const rawMonths=lastDate?Math.round((Date.now()-new Date(lastDate).getTime())/(30.44*86400000)):999;
        const monthsSince=Math.max(0,rawMonths);
        const rawPct=Math.round(monthsSince/s.intervalMonths*100);
        const pct=Math.max(0,Math.min(100,rawPct));
        const remaining=s.intervalMonths-monthsSince;
        const status=remaining<=0?'over':remaining<=2?'due':'ok';
        const badge=status==='over'?`<span class="maint-badge maint-over">${t('maintenanceOverdue')}</span>`
          :status==='due'?`<span class="maint-badge maint-due">${t('maintenanceDue')}</span>`
          :`<span class="maint-badge maint-ok">${t('maintenanceOk')}</span>`;
        const barColor=rawMonths<=0?'var(--dim)':status==='over'?'var(--red)':status==='due'?'var(--orange)':'var(--green)';
        h+=`<div class="maint-item">
          <span>${icon}</span>
          <div class="maint-label">${maintLabel(s.type)}</div>
          <div class="maint-bar"><div class="maint-bar-fill" style="width:${pct}%;background:${barColor}"></div></div>
          <div class="maint-info">${monthsSince}/${s.intervalMonths} mnd</div>
          ${badge}
        </div>`;
      } else {
        h+=`<div class="maint-item"><span>${icon}</span><div class="maint-label">${maintLabel(s.type)}</div><div></div><div class="maint-info">${last?last.date:t('maintenanceNever')}</div><div></div></div>`;
      }
    }
    h+=`</div>`;
  }

  // ── Fuel log ──
  h+=`<div class="card"><div class="card-title">${t('fuelLog')}</div>`;
  if(eng.fuelLog.length){
    h+=`<div class="wx-scroll"><table class="fuel-table"><tr>
      <th>${t('fuelDate')}</th><th>${t('fuelHours')}</th><th>L</th><th>${t('fuelPricePerL')}</th><th>${t('fuelTotal')}</th><th></th><th></th>
    </tr>`;
    for(const f of eng.fuelLog){
      h+=`<tr id="fuel-row-${f.id}">
        <td>${f.date}</td><td>${f.hours}</td><td>${f.liters}</td>
        <td class="fuel-cost">${f.pricePerLiter!==null?'€'+nf(f.pricePerLiter,2):'—'}</td>
        <td class="fuel-cost">${f.totalCost!==null?'€'+nf(f.totalCost,2):'—'}</td>
        <td>${f.fullTank?'⛽':''} ${f.note?'<span class="fuel-note">'+esc(f.note)+'</span>':''}</td>
        <td class="nowrap">
          <span class="ev-note-btn" onclick="editFuel('${f.id}')">✏️</span>
          <span class="ev-del" onclick="deleteFuel('${f.id}')" class="action-btn">✕</span>
        </td>
      </tr>`;
    }
    h+=`</table></div>`;
  }
  h+=`<div class="ev-add-bar"><span class="btn btn-sm btn-blue" onclick="showAddFuel()">+ ${t('fuelAdd')}</span></div>
  <div class="eng-form hidden" id="fuel-form">
    <input type="hidden" id="ef-edit-id" value="">
    <div class="eng-form-row">
      <div><label class="eng-field-label">${t('fuelDate')}</label><input type="date" id="ef-date" value="${new Date().toISOString().split('T')[0]}"></div>
      <div><label class="eng-field-label">${t('fuelHours')} ⏱</label><input type="number" id="ef-hours" step="0.1" value="${(eng.totalHours||0).toFixed(1)}"></div>
    </div>
    <div class="eng-form-row">
      <div><label class="eng-field-label">${t('fuelLiters')}</label><input type="number" id="ef-liters" step="0.1"></div>
      <div><label class="eng-field-label">${t('fuelPricePerL')}</label><input type="number" id="ef-price" step="0.01"></div>
    </div>
    <div class="eng-form-row">
      <div><label class="eng-field-label">${t('fuelNote')}</label><input type="text" id="ef-note" placeholder="${t('fuelNote')}"></div>
      <label class="self-end"><input type="checkbox" id="ef-full" checked> ${t('fuelFullTank')}</label>
    </div>
    <div class="eng-form-row">
      <span class="btn btn-sm btn-blue" onclick="saveFuel()">✓</span>
      <span class="btn btn-sm" onclick="cancelFuelEdit()">✕</span>
    </div>
  </div></div>`;

  // ── Maintenance history ──
  h+=`<div class="card"><div class="card-title">${t('maintenanceLog')}</div>`;
  if(eng.maintenance.length){
    for(const m of eng.maintenance){
      const icon=MAINT_ICONS[m.type]||'🔧';
      h+=`<div class="hist-item" id="maint-row-${m.id}">
        <span class="hist-date">${m.date}</span>
        <span class="hist-hours">${m.hours}${t('durH')}</span>
        <span class="hist-icon">${icon}</span>
        <span class="flex-1">${esc(maintLabel(m.type))}${m.note?' — <span class="fuel-note">'+esc(m.note)+'</span>':''}</span>
        <span class="ev-note-btn" onclick="editMaint('${m.id}')">✏️</span>
        <span class="ev-del" onclick="deleteMaint('${m.id}')" class="action-btn">✕</span>
      </div>`;
    }
  } else {
    h+=`<div class="empty">—</div>`;
  }
  h+=`<div class="ev-add-bar"><span class="btn btn-sm btn-blue" onclick="showAddMaint()">+ ${t('maintenanceAdd')}</span></div>
  <div class="eng-form hidden" id="maint-form">
    <input type="hidden" id="em-edit-id" value="">
    <div class="eng-form-row">
      <div><label class="eng-field-label">${t('fuelDate')}</label><input type="date" id="em-date" value="${new Date().toISOString().split('T')[0]}"></div>
      <div><label class="eng-field-label">${t('fuelHours')} ⏱</label><input type="number" id="em-hours" step="0.1" value="${(eng.totalHours||0).toFixed(1)}"></div>
    </div>
    <div class="eng-form-row">
      <div><label class="eng-field-label">${t('maintenanceType')}</label><select id="em-type">
        <optgroup label="${t('engineTab')}">
          ${['oil','gearbox','impeller','fuel_filter','air_filter'].map(k=>`<option value="${k}">${MAINT_ICONS[k]} ${maintLabel(k)}</option>`).join('')}
        </optgroup>
        <optgroup label="⛵">
          ${['sail_inspect','rigging','rig_check','winch_lube','windlass','lines','nav_lights'].map(k=>`<option value="${k}">${MAINT_ICONS[k]} ${maintLabel(k)}</option>`).join('')}
        </optgroup>
        <optgroup label="🚢">
          ${['antifouling','zincs','underwater_inspect','shaft_seal'].map(k=>`<option value="${k}">${MAINT_ICONS[k]} ${maintLabel(k)}</option>`).join('')}
        </optgroup>
        <optgroup label="🦺">
          ${['lifejacket','extinguisher','flares','lifebuoy'].map(k=>`<option value="${k}">${MAINT_ICONS[k]} ${maintLabel(k)}</option>`).join('')}
        </optgroup>
        <optgroup label="⚡">
          ${['battery','electronics','wiring'].map(k=>`<option value="${k}">${MAINT_ICONS[k]} ${maintLabel(k)}</option>`).join('')}
        </optgroup>
        <option value="other">🔧 ${maintLabel('other')}</option>
      </select></div>
    </div>
    <div class="eng-form-row">
      <div><label class="eng-field-label">${t('fuelNote')}</label><input type="text" id="em-note" placeholder="${t('fuelNote')}"></div>
    </div>
    <div class="eng-form-row">
      <span class="btn btn-sm btn-blue" onclick="saveMaint()">✓</span>
      <span class="btn btn-sm" onclick="cancelMaintEdit()">✕</span>
    </div>
  </div></div>`;

  el.innerHTML=h;
  loadChips();
}

/** Hide/show a form by its 'hidden' class — the single source of truth for
 *  visibility (previously this toggled inline style.display, which fought
 *  with editCrew()/showAddEvent() using classList, causing forms to open
 *  with stale data from a prior edit). Kept for any form that has no
 *  separate "open for editing" state to reset. */
function toggleEngForm(id){
  const el=document.getElementById(id);
  if(!el) return;
  const show=el.classList.contains('hidden');
  el.classList.toggle('hidden',!show);
  if(show) setTimeout(()=>el.scrollIntoView({behavior:'smooth',block:'nearest'}),50);
}
async function saveFuel(){
  const dateVal=document.getElementById('ef-date').value;
  if(!dateVal||!/^\d{4}-\d{2}-\d{2}$/.test(dateVal)){toast(t('fuelDate')+'?','err');return;}
  const liters=parseFloat(document.getElementById('ef-liters').value);
  if(!liters||liters<=0||liters>9999){toast('Liters?','err');return;}
  const hours=parseFloat(document.getElementById('ef-hours').value);
  if(isNaN(hours)||hours<0){toast(t('fuelHours')+'?','err');return;}
  const price=parseFloat(document.getElementById('ef-price').value);
  const editId=document.getElementById('ef-edit-id').value;
  const data={
    date:dateVal,
    hours,
    liters,
    pricePerLiter:isNaN(price)||price<0?null:price,
    totalCost:isNaN(price)||price<0?null:Math.round(liters*price*100)/100,
    fullTank:document.getElementById('ef-full').checked,
    note:document.getElementById('ef-note').value.trim().substring(0,500)
  };
  try{
    if(editId){
      data.action='updateFuel'; data.id=editId;
    } else {
      data.action='addFuel';
    }
    await postApi('/api/engine',data);
    toast('⛽ ✓','ok',2000);showEngine();
  }catch(e){toast('Error: '+e.message,'err');}
}
/** Open the fuel form empty, for adding a new entry — see showAddCrew()
 *  for why an explicit reset is needed rather than a plain toggle. */
function showAddFuel(){
  document.getElementById('ef-edit-id').value='';
  document.getElementById('ef-date').value='';
  document.getElementById('ef-hours').value='';
  document.getElementById('ef-liters').value='';
  document.getElementById('ef-price').value='';
  document.getElementById('ef-note').value='';
  document.getElementById('ef-full').checked=false;
  const form=document.getElementById('fuel-form');
  form.classList.remove('hidden');
  setTimeout(()=>form.scrollIntoView({behavior:'smooth',block:'nearest'}),50);
}
function editFuel(id){
  // Find fuel entry from rendered data
  api('/api/engine').then(eng=>{
    const f=eng.fuelLog.find(x=>x.id===id);
    if(!f) return;
    document.getElementById('ef-edit-id').value=id;
    document.getElementById('ef-date').value=f.date||'';
    document.getElementById('ef-hours').value=f.hours||'';
    document.getElementById('ef-liters').value=f.liters||'';
    document.getElementById('ef-price').value=f.pricePerLiter!==null?f.pricePerLiter:'';
    document.getElementById('ef-note').value=f.note||'';
    document.getElementById('ef-full').checked=!!f.fullTank;
    const form=document.getElementById('fuel-form');
    if(form){form.classList.remove('hidden');setTimeout(()=>form.scrollIntoView({behavior:'smooth',block:'nearest'}),50);}
  });
}
function cancelFuelEdit(){
  document.getElementById('ef-edit-id').value='';
  document.getElementById('fuel-form').classList.add('hidden');
}
async function deleteFuel(id){
  if(!confirm('Delete?'))return;
  try{await postApi('/api/engine',{action:'deleteFuel',id});showEngine();}catch(e){toast('Error','err');}
}
async function saveMaint(){
  const dateVal=document.getElementById('em-date').value;
  if(!dateVal||!/^\d{4}-\d{2}-\d{2}$/.test(dateVal)){toast(t('fuelDate')+'?','err');return;}
  const hours=parseFloat(document.getElementById('em-hours').value);
  if(isNaN(hours)||hours<0){toast(t('fuelHours')+'?','err');return;}
  const editId=document.getElementById('em-edit-id').value;
  const data={
    date:dateVal,
    hours,
    type:document.getElementById('em-type').value,
    note:document.getElementById('em-note').value.trim().substring(0,500)
  };
  try{
    if(editId){
      data.action='updateMaintenance'; data.id=editId;
    } else {
      data.action='addMaintenance';
    }
    await postApi('/api/engine',data);
    toast('🔧 ✓','ok',2000);showEngine();
  }catch(e){toast('Error: '+e.message,'err');}
}
/** Open the maintenance form empty, for adding a new entry — see
 *  showAddCrew() for why an explicit reset is needed rather than a plain
 *  toggle. */
function showAddMaint(){
  document.getElementById('em-edit-id').value='';
  document.getElementById('em-date').value='';
  document.getElementById('em-hours').value='';
  document.getElementById('em-type').value='other';
  document.getElementById('em-note').value='';
  const form=document.getElementById('maint-form');
  form.classList.remove('hidden');
  setTimeout(()=>form.scrollIntoView({behavior:'smooth',block:'nearest'}),50);
}
function editMaint(id){
  api('/api/engine').then(eng=>{
    const m=eng.maintenance.find(x=>x.id===id);
    if(!m) return;
    document.getElementById('em-edit-id').value=id;
    document.getElementById('em-date').value=m.date||'';
    document.getElementById('em-hours').value=m.hours||'';
    document.getElementById('em-type').value=m.type||'other';
    document.getElementById('em-note').value=m.note||'';
    const form=document.getElementById('maint-form');
    if(form){form.classList.remove('hidden');setTimeout(()=>form.scrollIntoView({behavior:'smooth',block:'nearest'}),50);}
  });
}
function cancelMaintEdit(){
  document.getElementById('em-edit-id').value='';
  document.getElementById('maint-form').classList.add('hidden');
}
async function deleteMaint(id){
  if(!confirm('Delete?'))return;
  try{await postApi('/api/engine',{action:'deleteMaintenance',id});showEngine();}catch(e){toast('Error','err');}
}
async function saveEngConfig(){
  try{
    await postApi('/api/engine',{
      action:'config',
      tankCapacityLiters:parseFloat(document.getElementById('ec-cap').value)||0,
      baseHours:parseFloat(document.getElementById('ec-base').value)||0,
      tankSensorPath:document.getElementById('ec-tank').value.trim()
    });
    toast('✓','ok',1500);
  }catch(e){toast('Error','err');}
}

async function saveMaintIntervals(count){
  try{
    const eng=await api('/api/engine');
    const schedule=eng.schedule||[];
    for(let i=0;i<count&&i<schedule.length;i++){
      const hEl=document.getElementById('ms-h-'+i);
      const mEl=document.getElementById('ms-m-'+i);
      if(hEl) schedule[i].intervalHours=parseInt(hEl.value)||0;
      if(mEl) schedule[i].intervalMonths=parseInt(mEl.value)||0;
    }
    await postApi('/api/engine',{action:'updateSchedule',schedule});
    toast('✓','ok',1500);
  }catch(e){toast('Error: '+e.message,'err');}
}

/* ════════════════════════════════════════════════════
   POWER TAB
   ════════════════════════════════════════════════════ */
/** Render the power/electrical tab with live battery and charger data. */
async function showPower(){
  stopAuto();destroyMap();
  currentView={type:'list'};
  if(!_fromPop) history.pushState({type:'list',tab:'power'},'','#list');
  const el=document.getElementById('app');
  el.innerHTML=renderTabs()+`<div class="loading">${t('loading')}</div>`;

  let pw;
  try{pw=await api('/api/power');}catch(e){
    el.innerHTML=renderTabs()+`<div class="card"><div class="empty">${t('powerNoData')}<br><span class="meta-text">${t('powerHint')}</span></div></div>`;
    loadChips();return;
  }

  const hasData=pw.voltage!==null||pw.soc!==null||pw.current!==null;
  let h=renderTabs();

  if(!hasData){
    h+=`<div class="card"><div class="empty">${t('powerNoData')}<br><span class="meta-text">${t('powerHint')}</span></div></div>`;
    el.innerHTML=h;loadChips();return;
  }

  // ── House bank ──
  h+=`<div class="card"><div class="card-title">${t('powerBank1')}</div><div class="pwr-grid">`;
  if(pw.voltage!==null){
    const vColor=pw.voltage>=12.4?'var(--green)':pw.voltage>=12.0?'var(--orange)':'var(--red)';
    h+=`<div class="pwr-cell"><div class="pwr-val" style="color:${vColor}">${nf(pw.voltage,2)}</div><div class="pwr-unit">V</div></div>`;
  }
  if(pw.current!==null){
    const sign=pw.current>=0?'+':'';
    const cColor=pw.current>=0?'var(--green)':'var(--red)';
    h+=`<div class="pwr-cell"><div class="pwr-val" style="color:${cColor}">${sign}${nf(pw.current,1)}</div><div class="pwr-unit">A</div></div>`;
  }
  if(pw.watts!==null){
    const sign=pw.watts>=0?'+':'';
    h+=`<div class="pwr-cell"><div class="pwr-val">${sign}${pw.watts}</div><div class="pwr-unit">W</div></div>`;
  }
  if(pw.soc!==null){
    const sColor=pw.soc>=50?'var(--green)':pw.soc>=25?'var(--orange)':'var(--red)';
    h+=`<div class="pwr-cell"><div class="pwr-val" style="color:${sColor}">${pw.soc}</div><div class="pwr-unit">% SOC</div></div>`;
  }
  h+=`</div>`;
  // SOC bar
  if(pw.soc!==null){
    const sColor=pw.soc>=50?'var(--green)':pw.soc>=25?'var(--orange)':'var(--red)';
    h+=`<div class="eng-tank" class="soc-bar"><div class="eng-tank-bar"><div class="eng-tank-fill" style="width:${pw.soc}%;background:${sColor}"></div></div></div>`;
  }
  if(pw.batteryTemp!==null){
    h+=`<div class="batt-temp">${t('powerBattTemp')}: ${pw.batteryTemp}°C</div>`;
  }
  h+=`</div>`;

  // ── Start battery (bank 2) ──
  if(pw.voltage2!==null){
    h+=`<div class="card"><div class="card-title">${t('powerBank2')}</div><div class="pwr-grid">`;
    const vColor=pw.voltage2>=12.4?'var(--green)':pw.voltage2>=12.0?'var(--orange)':'var(--red)';
    h+=`<div class="pwr-cell"><div class="pwr-val" style="color:${vColor}">${nf(pw.voltage2,2)}</div><div class="pwr-unit">V</div></div>`;
    if(pw.current2!==null) h+=`<div class="pwr-cell"><div class="pwr-val">${nf(pw.current2,1)}</div><div class="pwr-unit">A</div></div>`;
    h+=`</div></div>`;
  }

  // ── Sources (charger / alternator / solar) ──
  const sources=[];
  if(pw.chargerCurrent!==null) sources.push({label:t('powerCharger'),val:nf(pw.chargerCurrent,1),unit:'A',icon:'🔌'});
  if(pw.alternatorCurrent!==null) sources.push({label:t('powerAlternator'),val:nf(pw.alternatorCurrent,1),unit:'A',icon:'⚡'});
  if(pw.solarCurrent!==null||pw.solarVoltage!==null){
    const watts=(pw.solarCurrent!==null&&pw.solarVoltage!==null)?Math.round(pw.solarCurrent*pw.solarVoltage):null;
    sources.push({label:t('powerSolar'),val:watts!==null?watts:nf((pw.solarCurrent||0),1),unit:watts!==null?'W':'A',icon:'☀️'});
  }
  if(sources.length){
    h+=`<div class="card"><div class="card-title">${t('powerCharger')} / ${t('powerSolar')}</div><div class="pwr-grid">`;
    for(const s of sources){
      h+=`<div class="pwr-cell"><div class="tiny-text">${s.icon} ${s.label}</div><div class="pwr-val" class="pwr-source-val">${s.val}</div><div class="pwr-unit">${s.unit}</div></div>`;
    }
    h+=`</div></div>`;
  }

  // ── Today's Ah consumed ──
  if(pw.todayAh){
    h+=`<div class="card"><div class="set-row"><div class="set-label">${t('powerTodayAh')}</div><div>${pw.todayAh} Ah</div></div></div>`;
  }

  // ── Auto-refresh ──
  h+=`<div class="pwr-refresh"><span class="btn btn-sm" id="pwr-refresh" onclick="showPower()">⟳ ${t('refresh')||'Refresh'}</span></div>`;

  el.innerHTML=h;
  loadChips();
}

async function viewVoyage(vid){return guard(async()=>{
  stopAuto();destroyMap();
  currentView={type:'voyage',vid};
  if(!_fromPop) history.pushState({type:'voyage',vid},'','#voyage/'+vid);
  const el=document.getElementById('app');
  el.innerHTML=`<div class="loading">${t('analyzing')}</div>`;

  let v;
  try{
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),60000);
    const r=await fetch(API_BASE+'/api/voyages/'+vid+'/stats',{signal:controller.signal});
    clearTimeout(timeout);
    if(!r.ok) throw new Error('HTTP '+r.status);
    v=await r.json();
  }catch(e){
    el.innerHTML=`<div class="topbar"><div class="topbar-left"><a class="back" onclick="activeTab='voyages';showList()">‹<span class="back-text">${t('back')}</span></a><span class="topbar-title">${t('voyages')}</span></div></div>
      <div class="card"><div class="empty">${e.name==='AbortError'?t('voyageTimeout'):t('errorPrefix')+': '+esc(e.message)}</div></div>`;
    return;
  }

  // Missing logs warning
  let missingHtml='';
  if(v.missingLogs&&v.missingLogs.length){
    missingHtml=`<div class="card" class="warning-card">
      <div class="warning-title">⚠ ${t('voyageMissing',v.missingLogs.length)}</div>
      <div class="warning-detail">${v.missingLogs.map(f=>f.replace('nmea0183_','').replace('.log','')).join(', ')}</div>
    </div>`;
  }

  let h=`<div class="topbar">
    <div class="topbar-left"><a class="back" onclick="activeTab='voyages';showList()">‹<span class="back-text">${t('back')}</span></a><span class="topbar-title">${esc(v.name)}</span></div>
    <div class="topbar-right">
      <span class="btn btn-sm" onclick="toggleExport()">⬇</span>
      <span class="btn btn-sm" onclick="editVoyage('${vid}')">✏️</span>
      <span class="btn btn-sm btn-red" onclick="deleteVoyage('${vid}','${esc(v.name)}')">🗑</span>
    </div>
  </div>
  <div class="export-panel" id="export-panel">
    <div class="export-btns">
      <a class="btn btn-sm" id="exp-gpx" href="#">GPX</a>
      <a class="btn btn-sm" href="/api/voyages/${vid}/csv?lang=${curLang}">CSV</a>
    </div>
    <div class="export-opts">
      <label><input type="checkbox" id="exp-ais" ${P.gpxAis?'checked':''} onchange="setSave('gpxAis',this.checked);updateGpxUrl()"> AIS</label>
      <label><input type="checkbox" id="exp-ev" ${P.gpxEvents!==false?'checked':''} onchange="setSave('gpxEvents',this.checked);updateGpxUrl()"> Events</label>
    </div>
    <span class="export-close" onclick="toggleExport()" title="${t('close')||'Close'}">✕</span>
  </div>`;
  _expBase='/api/voyages/'+vid+'/gpx';
  setTimeout(updateGpxUrl,0);

  h+=missingHtml;

  // Map
  if(v.track&&v.track.length>0){
    h+='<div class="card"><div id="map"></div></div>';
  }

  // Combined stats
  h+='<div class="card"><div class="card-title">'+t('voyageTotal')+' — '+v.days+' '+t('voyageDays')+'</div><div class="stats-grid">';
  h+=sgSec(t('navigation'));
  h+=sg(t('distance'),cvtDist(v.totalDistanceNm),uDist());
  h+=sg(t('duration'),fmtDur(v.durationHours),'');
  h+=sg(t('sogAvg'),cvtSpeed(v.sogAvgKn),uSpeed());
  h+=sg(t('sogMax'),cvtSpeed(v.sogMaxKn),uSpeed());
  h+=sg(t('start'),fmtTime(v.startTime),'');
  h+=sg(t('end'),fmtTime(v.endTime),'');
  // Time breakdown — sum across all days
  const totalTransit = (v.perDay||[]).reduce((s,d)=>s+(d.transitHours||0),0);
  const totalAnchor  = (v.perDay||[]).reduce((s,d)=>s+(d.anchorHours||0),0);
  const totalMoored  = (v.perDay||[]).reduce((s,d)=>s+(d.mooredHours||0),0);
  if(totalTransit>0||totalAnchor>0||totalMoored>0){
    h+=sgSec(t('timeBreakdown')||'Time breakdown');
    if(totalTransit>0) h+=sg(t('transitTime')||'⛵ Varend',fmtDur(totalTransit),'');
    if(totalAnchor>0)  h+=sg(t('anchorTime')||'⚓ Voor anker',fmtDur(totalAnchor),'');
    if(totalMoored>0)  h+=sg(t('mooredTime')||'🏁 Afgemeerd',fmtDur(totalMoored),'');
  }
  if(v.twsAvgKn||v.twsMaxKn){
    h+=sgSec(t('wind'));
    h+=sg(t('twsAvg'),cvtWind(v.twsAvgKn),uWind());
    h+=sg(t('twsMax'),cvtWind(v.twsMaxKn),uWind());
  }
  h+=sgSec(t('engine'));
  h+=sg(t('engineRunTime'),v.totalEngineHours>0?fmtDur(v.totalEngineHours):'—','');
  h+=sg(t('periods'),v.totalEnginePeriods,'');
  if(v.engineMeterEnd!==null&&v.engineMeterEnd!==undefined){
    if(v.totalEngineHours>0&&v.engineMeterStart!==null&&v.engineMeterStart!==undefined)
      h+=sg(t('engineMeterStart'),nf((+v.engineMeterStart),1),'h');
    h+=sg(t('engineMeterEnd'),nf((+v.engineMeterEnd),1),'h');
  }
  if(v.depthSamples>0){
    h+=sgSec(t('depth'));
    h+=sg(t('depthMin'),cvtDepth(v.depthMinM),uDepth());
    h+=sg(t('depthMax'),cvtDepth(v.depthMaxM),uDepth());
    h+=sg(t('depthAvg'),cvtDepth(v.depthAvgM),uDepth());
  }
  if(v.rsaSamples>0||v.xteSamples>0||v.apSegments){
    h+=sgSec(t('autopilot'));
    if(v.rsaSamples) h+=sg(t('rudderAvg'),v.rsaAvgDeg,'°');
    if(v.rsaSamples) h+=sg(t('rudderMax'),v.rsaMaxDeg,'°');
    if(v.xteSamples) h+=sg(t('xteAvg'),v.xteAvgNm,'nm');
    if(v.xteSamples) h+=sg(t('xteMax'),v.xteMaxNm,'nm');
    if(v.apSegments) h+=sg(t('apSegments'),v.apSegments.length,'');
  }
  h+='</div></div>';

  // Per-day comparison table
  if(v.perDay&&v.perDay.length>1){
    const bestDist=Math.max(...v.perDay.map(d=>d.distanceNm||0));
    const bestSog=Math.max(...v.perDay.map(d=>d.sogMaxKn||0));
    const bestWind=Math.max(...v.perDay.map(d=>d.twsMaxKn||0));
    h+=`<div class="card"><div class="card-title">${t('voyagePerDay')}</div>
      <div class="wx-scroll"><table class="v-day-table">
      <tr><th>${t('date')}</th><th>${t('distance')}</th><th>${t('sogAvg')}</th><th>${t('sogMax')}</th><th>${t('twsAvg')}</th><th>⛵</th><th>⚓</th><th>🏁</th><th>${t('hours')}</th><th>${t('events')}</th></tr>`;
    for(const d of v.perDay){
      const date=d.logDate||d.filename.replace('nmea0183_','').replace('.log','');
      h+=`<tr>
        <td><a class="flink" onclick="viewFile('${d.filename}')">${date}</a></td>
        <td class="${d.distanceNm===bestDist?'v-best':''}">${cvtDist(d.distanceNm)||'—'} ${uDist()}</td>
        <td>${cvtSpeed(d.sogAvgKn)||'—'} ${uSpeed()}</td>
        <td class="${d.sogMaxKn===bestSog?'v-best':''}">${cvtSpeed(d.sogMaxKn)||'—'} ${uSpeed()}</td>
        <td>${cvtWind(d.twsAvgKn)||'—'} ${uWind()}</td>
        <td title="${t('transitTime')||'Varend'}">${d.transitHours>0?fmtDur(d.transitHours):'—'}</td>
        <td title="${t('anchorTime')||'Voor anker'}">${d.anchorHours>0?fmtDur(d.anchorHours):'—'}</td>
        <td title="${t('mooredTime')||'Afgemeerd'}">${d.mooredHours>0?fmtDur(d.mooredHours):'—'}</td>
        <td>${d.engineHours>0?fmtDur(d.engineHours):'—'}</td>
        <td>${d.eventCount||0}</td>
      </tr>`;
    }
    h+='</table></div></div>';
  }

  // Voyage notes
  h+=`<div class="card">
    <div class="card-title">${t('voyageNote')}</div>
    <div class="log-note-wrap">
      <textarea class="log-note-area" id="voyage-note" placeholder="${t('voyageNotePlaceholder')}" rows="3" oninput="markVoyageNoteDirty()">${v.note?esc(v.note):''}</textarea>
      <div class="log-note-bar"><span class="btn btn-sm btn-blue log-note-save" id="voyage-note-save" onclick="saveVoyageNote('${vid}')">✓</span></div>
    </div>
  </div>`;

  // Events with day filter
  if(v.events&&v.events.length>0){
    const evDays=[...new Set(v.events.map(e=>e.logDate).filter(Boolean))];
    h+=`<div class="card"><div class="card-title">${t('events')} (${v.events.length})</div>`;
    if(evDays.length>1){
      h+=`<div class="ev-day-filter">
        <span class="ev-day-btn active" onclick="filterVoyageEvents(null,this)">All</span>`;
      for(const d of evDays) h+=`<span class="ev-day-btn" onclick="filterVoyageEvents('${d}',this)">${d}</span>`;
      h+=`</div>`;
    }
    h+=`<div class="ev-list" id="v-ev-list">`;
    for(const ev of v.events){
      const icon=evIcon(ev);
      const logFile=ev.logFile||'';
      h+=`<div class="ev-item ev-type-${ev.type}" data-day="${ev.logDate||''}">
        <span class="ev-date">${ev.logDate||''}</span>
        <span class="ev-time">${fmtHM(ev.time)}</span>
        <span class="ev-icon">${icon}</span>
        <span class="ev-detail">${esc(evText(ev))}${meterBadge(ev,logFile,vid)}${placeButton(ev,logFile,vid)}</span>
        ${ev.manual
          ?`<span class="ev-note-btn" onclick="showEditEvent('${logFile}','${ev.type}','${ev.time}','${esc(ev.detail||'').replace(/'/g,"&#39;")}','${ev.note?esc(ev.note).replace(/'/g,"&#39;"):''}')" title="Edit">✏️</span><span class="ev-del" onclick="delEvent('${logFile}','${ev.type}','${ev.time}','${vid}')" title="${t('evDelete')}">✕</span>`
          :evEditButton(ev,logFile,vid)}
      </div>`;
      if(ev.note) h+=`<div class="ev-note" data-day="${ev.logDate||''}"><span class="ev-note-text">${esc(ev.note)}</span><span class="ev-note-del" onclick="if(confirm('Delete?'))saveNote('${logFile}','${ev.type}','${ev.time}','','${vid}','${esc(evId(ev)).replace(/'/g,"&#39;")}')">✕</span></div>`;
    }
    h+='</div></div>';
  }

  el.innerHTML=h;

  // Render map with per-day colored tracks
  if(v.track&&v.track.length>0&&typeof L!=='undefined'){
    document.documentElement.style.setProperty('--map-h',P.mapHeight||'45vh');
    leafletMap=L.map('map',{zoomControl:true,attributionControl:false,dragging:!L.Browser.mobile,tap:false});
    L.control.attribution({prefix:false,position:'bottomright'}).addTo(leafletMap);
    L.tileLayer('/tiles/osm/{z}/{x}/{y}.png',{attribution:'© OSM',maxZoom:18}).addTo(leafletMap);
    if(P.seaMap) L.tileLayer('/tiles/seamark/{z}/{x}/{y}.png',{maxZoom:18,opacity:.8}).addTo(leafletMap);

    const dayColors=['#2dd4bf','#22c55e','#f59e0b','#a78bfa','#f87171','#7dd3fc','#f59e0b','#ec4899'];
    let allBounds=[];
    for(let di=0;di<v.perDay.length;di++){
      const dayTrack=v.track.filter(pt=>{
        if(!pt.time)return false;
        const d=pt.time.split('T')[0];
        return d===(v.perDay[di].logDate||'');
      });
      if(!dayTrack.length) continue;
      const coords=dayTrack.map(p=>[p.lat,p.lon]);
      const col=dayColors[di%dayColors.length];
      L.polyline(coords,{color:col,weight:3,opacity:.8}).addTo(leafletMap);
      allBounds=allBounds.concat(coords);
    }
    // If no date-match (e.g. no time), fall back to single track
    if(!allBounds.length){
      const coords=v.track.map(p=>[p.lat,p.lon]);
      L.polyline(coords,{color:'#2dd4bf',weight:3}).addTo(leafletMap);
      allBounds=coords;
    }
    // Event markers
    const evColors={engine:'#f59e0b',course:'#7dd3fc',wind:'#a78bfa',battery:'#f87171',hazard:'#f87171',sighting:'#22c55e',vhf:'#2dd4bf',dsc:'#ec4899',note:'#888',custom:'#f59e0b'};
    for(const ev of (v.events||[])){
      if(!ev.time)continue;
      const col=evColors[ev.type]||'#f59e0b';
      const icon=evIcon(ev);
      let evLat=null,evLon=null;
      if(ev.lat&&ev.lon){evLat=ev.lat;evLon=ev.lon;}
      else{
        const evTime=new Date(ev.time).getTime();
        let closest=null,minDt=Infinity;
        for(const pt of v.track){if(!pt.time)continue;const dt=Math.abs(new Date(pt.time).getTime()-evTime);if(dt<minDt){minDt=dt;closest=pt;}}
        if(closest&&minDt<300000){evLat=closest.lat;evLon=closest.lon;}
      }
      if(evLat!==null&&evLon!==null){
        const marker=ev.type==='dsc'
          ? L.circleMarker([evLat,evLon],{radius:8,color:col,fillColor:col,fillOpacity:.9,weight:3})
          : L.circleMarker([evLat,evLon],{radius:6,color:col,fillColor:col,fillOpacity:.9,weight:2});
        marker.bindPopup(`<b>${icon} ${fmtHM(ev.time)}</b><br>${esc(evText(ev))}${ev.note?'<br><i>'+esc(ev.note)+'</i>':''}`).addTo(leafletMap);
      }
    }
    if(allBounds.length){ _mapFitBounds=L.latLngBounds(allBounds).pad(.1); leafletMap.fitBounds(_mapFitBounds); }
  }
});}

async function editVoyage(vid){
  const el=document.getElementById('app');
  el.innerHTML=`<div class="loading">${t('loading')}</div>`;
  const [voyages,files]=await Promise.all([api('/api/voyages'),api('/api/logs')]);
  const voyage=voyages.find(v=>v.id===vid);
  if(!voyage){toast('Voyage not found','err');activeTab='voyages';showList();return;}

  let h=`<div class="topbar">
    <div class="topbar-left"><a class="back" onclick="viewVoyage('${vid}')">‹<span class="back-text">${t('back')}</span></a><span class="topbar-title">${t('voyages')}</span></div>
  </div>`;
  h+=`<div class="card"><div class="card-title">${esc(voyage.name)}</div><div class="v-create">
    <input type="text" id="v-edit-name" value="${esc(voyage.name)}" placeholder="${t('voyageName')}">
    <div class="meta-text">${t('voyageSelectLogs')}</div>
    <div class="v-log-select" id="v-edit-logs">`;
  for(const f of files){
    const checked=voyage.logs.includes(f.name)?'checked':'';
    h+=`<label class="v-log-row"><input type="checkbox" value="${f.name}" ${checked}><span class="v-log-date">${f.date}</span><span class="v-log-size">${fmtSize(f.size)}</span></label>`;
  }
  h+=`</div>
    <div class="btn-row">
      <span class="btn btn-blue" onclick="doUpdateVoyage('${vid}')">💾 ${t('evSave')}</span>
      <span class="btn" onclick="viewVoyage('${vid}')">${t('evCancel')}</span>
    </div>
  </div></div>`;
  el.innerHTML=h;
}

async function doUpdateVoyage(vid){
  const name=document.getElementById('v-edit-name').value.trim();
  const checks=document.querySelectorAll('#v-edit-logs input[type=checkbox]:checked');
  const logs=Array.from(checks).map(c=>c.value);
  if(!logs.length){toast(t('voyageNoLogs'),'err');return;}
  try{
    await postApi('/api/voyages',{action:'update',id:vid,name:name||undefined,logs});
    toast('Updated ✓','ok',2000);
    viewVoyage(vid);
  }catch(e){toast('Error: '+e.message,'err');}
}

async function deleteVoyage(vid,name){
  if(!confirm(t('voyageDeleteConfirm',name)))return;
  try{
    await postApi('/api/voyages',{action:'delete',id:vid});
    toast('Deleted','ok',2000);
    activeTab='voyages';showList();
  }catch(e){toast('Error: '+e.message,'err');}
}

async function postApi(path,data){
  const url=API_BASE+path;
  const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)});
  const body=await r.text();
  if(!r.ok) throw new Error(r.status+': '+body.substring(0,200));
  try{return JSON.parse(body);}catch(e){return body;}
}

/* ════════════════════════════════════════════════════
   DETAIL VIEW
   ════════════════════════════════════════════════════ */
async function viewFile(fn){return guard(async()=>{
  stopAuto();destroyMap();
  currentView={type:'detail',fn};
  window._currentLogFn=fn;
  if(!_fromPop) history.pushState({type:'detail',fn},'','#log/'+fn);
  const el=document.getElementById('app');
  el.innerHTML=`<div class="loading">${t('analyzing')}</div>`;

  const [stats,logData,allVoyages]=await Promise.all([
    api('/api/logs/'+fn+'/stats').catch(()=>null),
    api('/api/logs/'+fn+'?lines=50').catch(()=>null),
    api('/api/voyages').catch(()=>[])
  ]);
  const inVoyages=allVoyages.filter(v=>v.logs&&v.logs.includes(fn));

  let h='';
  currentLogDate=stats&&stats.logDate?stats.logDate:new Date().toISOString().split('T')[0];

  h+=`<div class="topbar">
    <div class="topbar-left"><a class="back" onclick="showList()">‹<span class="back-text">${t('back')}</span></a><span class="topbar-title">${stats?stats.filename.replace('nmea0183_','').replace('.log',''):fn}</span>${stats&&stats.gpsQuality?`<span class="gps-q gps-q-${stats.gpsQuality.status}" title="GPS: ${stats.gpsQuality.pct}% invalid${stats.checksumFails?' | '+stats.checksumFails+' checksum fails':''}"></span>`:''}</div>
    <div class="topbar-right">
      <span class="btn btn-sm" onclick="toggleExport()">⬇</span>
      ${fn!==activeLogFile?`<span class="btn btn-sm btn-red" onclick="delFile('${fn}')">🗑</span>`:''}
    </div>
  </div>
  <div class="export-panel" id="export-panel">
    <div class="export-btns">
      <a class="btn btn-sm" id="exp-gpx" href="#">GPX</a>
      <a class="btn btn-sm" href="/api/logs/${fn}/csv?lang=${curLang}">CSV</a>
      <a class="btn btn-sm" id="exp-download" href="/api/logs/${fn}/download">${t('download')}</a>
      <span class="btn btn-sm" onclick="printReport()">🖨</span>
      <a class="btn btn-sm" href="/api/logs/${fn}/report?lang=${curLang}" target="_blank">📋 ${t('reportGenerate')}</a>
      <span class="btn-polar-group">
        <a class="btn btn-sm btn-blue" id="exp-polar" href="/api/logs/${fn}/clean" title="${t('polarHint')||'Download without AIS and engine periods'}">⛵ ${t('polarDownload')||'Polar'}</a><label class="btn-polar-strict" title="${t('polarStrictHint')||'Keep only polar-essential sentences'}"><input type="checkbox" id="exp-strict" ${P.polarStrict?'checked':''} onchange="setSave('polarStrict',this.checked);updatePolarUrl('${fn}')">${t('polarStrict')||'Strict'}</label><span class="btn btn-sm btn-blue" style="border-left:1px solid rgba(255,255,255,.2);border-radius:0 6px 6px 0" onclick="savePolarToServer('${fn}')" title="${t('polarSaveHint')||'Save to polar_logs folder on server'}">💾</span>
      </span>
    </div>
    <div class="export-opts">
      <label><input type="checkbox" id="exp-ais" ${P.gpxAis?'checked':''} onchange="setSave('gpxAis',this.checked);updateGpxUrl()"> AIS</label>
      <label><input type="checkbox" id="exp-ev" ${P.gpxEvents!==false?'checked':''} onchange="setSave('gpxEvents',this.checked);updateGpxUrl()"> Events</label>
      <label title="${t('rawHint')||'Strip ISO timestamps from download (e.g. for OpenCPN VDR replay)'}"><input type="checkbox" id="exp-raw" ${P.dlRaw?'checked':''} onchange="setSave('dlRaw',this.checked);updateDownloadUrl('${fn}')"> ${t('rawDownload')||'Raw'}</label>
    </div>
    <span class="export-close" onclick="toggleExport()" title="${t('close')||'Close'}">✕</span>
  </div>`;
  if(inVoyages.length){
    h+=`<div class="voyage-link">${inVoyages.map(v=>`<a class="flink" onclick="viewVoyage('${v.id}')">📍 ${esc(v.name)}</a>`).join(' · ')}</div>`;
  }
  _expBase='/api/logs/'+fn+'/gpx';
  setTimeout(()=>{updateGpxUrl();updateDownloadUrl(fn);updatePolarUrl(fn);},0);

  if(stats&&stats.track&&stats.track.length>0){
    h+=`<div class="card map-card" id="map-card">
      <div class="map-toggle-btn" onclick="toggleMapExpand()" title="Expand / collapse map">⤢</div>
      <div id="map"></div>
      <div class="rp-bar" id="rp-bar">
        <div class="rp-bar-row1">
          <span class="rp-bar-t0" id="rp-bar-t0"></span>
          <input type="range" id="rp-bar-slider" min="0" max="1000" value="0" step="1" class="rp-bar-slider" disabled>
          <span class="rp-bar-t1" id="rp-bar-t1"></span>
          <span class="rp-bar-tnow" id="rp-bar-tnow"></span>
        </div>
        <div class="rp-bar-row2">
          <button class="btn btn-sm rp-bar-btn" id="rp-bar-play" onclick="rpBarToggle('${fn}')">▶</button>
          <button class="btn btn-sm rp-speed" id="rp-bs1" onclick="rpBarSpeed(1)">1×</button>
          <button class="btn btn-sm rp-speed active" id="rp-bs5" onclick="rpBarSpeed(5)">5×</button>
          <button class="btn btn-sm rp-speed" id="rp-bs30" onclick="rpBarSpeed(30)">30×</button>
          <button class="btn btn-sm rp-speed" id="rp-bs60" onclick="rpBarSpeed(60)">60×</button>
          <span class="rp-bar-inst" id="rp-bar-inst"></span>
        </div>
        <div class="rp-bar-table" id="rp-bar-table"></div>
      </div>
    </div>`;
  } else {
    h+=`<div class="card"><div class="empty">${t('noTrack')}</div></div>`;
  }

  if(stats){
    h+='<div class="card"><div class="stats-grid">';
    h+=sgSec(t('navigation'));
    h+=sg(t('distance'),cvtDist(stats.totalDistanceNm),uDist());
    h+=sg(t('duration'),fmtDur(stats.durationHours),'');
    h+=sg(t('sogAvg'),cvtSpeed(stats.sogAvgKn),uSpeed());
    h+=sg(t('sogMax'),cvtSpeed(stats.sogMaxKn),uSpeed());
    h+=sg(t('start'),fmtHM(stats.startTime),'');
    h+=sg(t('end'),fmtHM(stats.endTime),'');
    if(stats.transitHours>0||stats.anchorHours>0||stats.mooredHours>0){
      h+=sgSec(t('timeBreakdown')||'Time breakdown');
      if(stats.transitHours>0) h+=sg(t('transitTime')||'⛵ Varend',fmtDur(stats.transitHours),'');
      if(stats.anchorHours>0)  h+=sg(t('anchorTime')||'⚓ Voor anker',fmtDur(stats.anchorHours),'');
      if(stats.mooredHours>0)  h+=sg(t('mooredTime')||'🏁 Afgemeerd',fmtDur(stats.mooredHours),'');
      if(stats.stillPlaces&&stats.stillPlaces.length) h+=sg(t('stillPlaces'),[...new Set(stats.stillPlaces.map(p=>p.name))].map(esc).join(', '),'');
    }
    h+=sgSec(t('wind'));
    h+=sg(t('twsAvg'),cvtWind(stats.twsAvgKn),uWind());
    h+=sg(t('twsMax'),cvtWind(stats.twsMaxKn),uWind());
    h+=sg(t('twdAvg'),stats.twdAvgDeg,'°');
    h+=sg(t('twaAvg'),stats.twaAvgDeg,'°');
    h+=sg(t('twaMin'),stats.twaMinDeg,'°');
    h+=sg(t('twaMax'),stats.twaMaxDeg,'°');
    if(stats.tackCount>0){
      h+=sgSec(t('tacks')||'Overstagen');
      h+=sg(t('tackCount')||'Aantal',stats.tackCount,'');
      h+=sg(t('tackAngleAvg')||'Gem. hoek',stats.tackAngleAvgDeg,'°');
    }
    if(stats.gybeCount>0){
      h+=sgSec(t('gybes')||'Gijpen');
      h+=sg(t('gybeCount')||'Aantal',stats.gybeCount,'');
      h+=sg(t('gybeAngleAvg')||'Gem. hoek',stats.gybeAngleAvgDeg,'°');
    }
    h+=sgSec(t('engine'));
    h+=sg(t('engineRunTime'),stats.engineHours>0?fmtDur(stats.engineHours):'—','');
    h+=sg(t('periods'),stats.enginePeriods?stats.enginePeriods.length:0,'');
    if(stats.engineMeterEnd!==null&&stats.engineMeterEnd!==undefined){
      if(stats.engineHours>0&&stats.engineMeterStart!==null&&stats.engineMeterStart!==undefined)
        h+=sg(t('engineMeterStart'),nf((+stats.engineMeterStart),1),'h');
      h+=sg(t('engineMeterEnd'),nf((+stats.engineMeterEnd),1),'h'+(stats.engineMeterVerified?' ✓':(stats.engineHours>0?' ~':'')));
    }
    h+=sg(t('rpmData'),stats.rpmSamples,'');
    if(stats.vdoTrackPoints>0){
      h+=sg(t('vdoFallback')||'VDO track pts',stats.vdoTrackPoints,'');
    }
    if(stats.manualEngineHours>0){
      h+=sg(t('hoursManual')||'Manual',fmtDur(stats.manualEngineHours),'');
    }
    // Engine sensor readings from ESP32 monitor (XDR sentences)
    if(stats.engineTempSamples>0){
      h+=sg(t('engineTempAvg')||'Engine temp',stats.engineTempAvg,'°C');
      h+=sg(t('engineTempMax')||'Max temp',stats.engineTempMax,'°C');
    }
    if(stats.fuelLevelSamples>0){
      h+=sg(t('fuelLevelStart')||'Fuel start',stats.fuelLevelStart,'%');
      h+=sg(t('fuelLevelEnd')||'Fuel end',stats.fuelLevelEnd,'%');
    }
    if(stats.engineHours>0&&window._engAvgConsumption){
      h+=sg(t('fuelEstimate'),nf((stats.engineHours*window._engAvgConsumption),1),'L');
    }
    if(stats.fuelSegments){
      const fs=stats.fuelSegments;
      h+=sg(t('fuelMotorDist'),fs.motorDistNm,'nm');
      h+=sg(t('fuelSailDist'),fs.sailDistNm,'nm');
      h+=sg(t('fuelMotorPct'),fs.motorPct,'%');
      if(fs.estimatedLiters) h+=sg(t('fuelLperNm'),nf((fs.estimatedLiters/(fs.motorDistNm||1)),2),'');
    }
    if(stats.currentSamples>0||stats.socStart!==null){
      h+=sgSec(t('powerTab'));
      if(stats.ahConsumed) h+=sg(t('powerTodayAh'),stats.ahConsumed,'Ah');
      if(stats.socStart!==null&&stats.socEnd!==null) h+=sg(t('powerSoc'),stats.socStart+'% → '+stats.socEnd+'%','');
      if(stats.currentSamples) h+=sg(t('samples')||'Samples',stats.currentSamples,'');
    }
    if(stats.depthSamples>0){
      h+=sgSec(t('depth'));
      h+=sg(t('depthMin'),cvtDepth(stats.depthMinM),uDepth());
      h+=sg(t('depthMax'),cvtDepth(stats.depthMaxM),uDepth());
      h+=sg(t('depthAvg'),cvtDepth(stats.depthAvgM),uDepth());
      h+=sg(t('depthSamples'),stats.depthSamples,'');
    }
    if(stats.hdgSamples>0||stats.rsaSamples>0||stats.xteSamples>0){
      h+=sgSec(t('autopilot'));
      if(stats.hdgSamples) h+=sg(t('heading'),stats.hdgAvgDeg,'°');
      if(stats.rsaSamples) h+=sg(t('rudderAvg'),stats.rsaAvgDeg,'°');
      if(stats.rsaSamples) h+=sg(t('rudderMax'),stats.rsaMaxDeg,'°');
      if(stats.xteSamples) h+=sg(t('xteAvg'),stats.xteAvgNm,'nm');
      if(stats.xteSamples) h+=sg(t('xteMax'),stats.xteMaxNm,'nm');
      if(stats.apSegments) h+=sg(t('apSegments'),stats.apSegments.length,'');
    }
    h+='</div></div>';

    // ── Tack detail table ────────────────────────────────────────────
    if(stats.tacks&&stats.tacks.length>0){
      h+=`<div class="card"><div class="card-title">${t('tacks')||'Overstagen'}</div>
        <div class="wx-scroll"><table class="v-day-table">
        <tr><th>${t('time')||'Tijd'}</th><th>${t('side')||'Kant'}</th><th>COG</th><th>Δ</th><th>AWA</th></tr>
        ${stats.tacks.map(tk=>`<tr>
          <td>${fmtHM(tk.time)}</td>
          <td>${tk.from}→${tk.to}</td>
          <td>${tk.cogBefore}°→${tk.cogAfter}°</td>
          <td>${tk.angleDeg}°</td>
          <td>${tk.awaBeforeDeg}°→${tk.awaAfterDeg}°</td>
        </tr>`).join('')}
        </table></div>
      </div>`;
    }

    // ── Gybe detail table ────────────────────────────────────────────
    if(stats.gybes&&stats.gybes.length>0){
      h+=`<div class="card"><div class="card-title">${t('gybes')||'Gijpen'}</div>
        <div class="wx-scroll"><table class="v-day-table">
        <tr><th>${t('time')||'Tijd'}</th><th>${t('side')||'Kant'}</th><th>COG</th><th>Δ</th><th>AWA</th></tr>
        ${stats.gybes.map(tk=>`<tr>
          <td>${fmtHM(tk.time)}</td>
          <td>${tk.from}→${tk.to}</td>
          <td>${tk.cogBefore}°→${tk.cogAfter}°</td>
          <td>${tk.angleDeg}°</td>
          <td>${tk.awaBeforeDeg}°→${tk.awaAfterDeg}°</td>
        </tr>`).join('')}
        </table></div>
      </div>`;
    }

    // ── Crew on board (this log/day) ──────────────────────────────
    // References the global crew list (crew.json) but the assignment itself
    // is per log file — this is how someone who joins partway through a
    // multi-day voyage is only marked present from the day they boarded,
    // since each day is its own log file.
    if(stats.trackPoints>0){
      h+=`<div class="card" id="crew-onboard-card">
        <div class="card-title">${t('crewOnBoard')||'Bemanning aan boord'}</div>
        <div class="card-body" id="crew-onboard-body"><span style="color:var(--muted);font-size:.85em">${t('loading')||'Laden…'}</span></div>
      </div>`;
    }

    // ── Polar performance (lazy — soft dependency on signalk-polar-performance) ──
    if(stats.trackPoints>0){
      h+=`<div class="card" id="polarperf-card">
        <div class="card-title">${t('polarPerf')||'Polaire performance'}</div>
        <div class="card-body" id="polarperf-body">
          <span class="btn btn-sm" onclick="loadPolarPerf('${fn}')">${t('polarPerfLoad')||'Berekenen'}</span>
        </div>
      </div>`;
    }

    // ── Charts section (after autopilot stats) ────────────────────
    h+=renderMiniCharts(stats,fn);
  }

  if(stats&&stats.events&&stats.events.length>0){
    h+=`<div class="card" id="ev-card"><div class="card-title">${t('events')}</div><div class="ev-list" id="ev-list">`;
    for(const ev of stats.events){
      const icon=evIcon(ev);
      h+=`<div class="ev-item ev-type-${ev.type}">
        <span class="ev-time">${fmtHM(ev.time)}</span>
        <span class="ev-icon">${icon}</span>
        <span class="ev-detail">${esc(evText(ev))}${meterBadge(ev,fn,null)}${placeButton(ev,fn,null)}</span>
        ${ev.manual
          ?`<span class="ev-note-btn" onclick="showEditEvent('${fn}','${ev.type}','${ev.time}','${esc(ev.detail||'').replace(/'/g,"&#39;")}','${ev.note?esc(ev.note).replace(/'/g,"&#39;"):''}')" title="Edit">✏️</span><span class="ev-del" onclick="delEvent('${fn}','${ev.type}','${ev.time}')" title="${t('evDelete')}">✕</span>`
          :evEditButton(ev,fn,null)}
      </div>`;
      if(ev.note) h+=`<div class="ev-note"><span class="ev-note-text">${esc(ev.note)}</span><span class="ev-note-del" onclick="if(confirm('Delete?'))saveNote('${fn}','${ev.type}','${ev.time}','',null,'${esc(evId(ev)).replace(/'/g,"&#39;")}')">✕</span></div>`;
    }
    h+='</div>';
  } else {
    h+=`<div class="card" id="ev-card"><div class="card-title">${t('events')}</div><div class="ev-list" id="ev-list"><div class="empty">—</div></div>`;
  }
  h+=`<div class="ev-add-bar">
    <span class="btn btn-sm btn-blue" onclick="showAddEvent('${fn}')">+ ${t('addEvent')}</span>
  </div>
  <div class="ev-form hidden" id="ev-form">
    <div class="ev-form-row">
      <select id="ev-type" onchange="onEventTypeChange()">
        <option value="note">📝 ${t('evTypeNote')}</option>
        <option value="hazard">⚠️ ${t('evTypeHazard')}</option>
        <option value="sighting">🐬 ${t('evTypeSighting')}</option>
        <option value="vhf">📻 ${t('evTypeVhf')}</option>
        <option value="engine">🔧 ${t('evTypeEngine')||'Engine'}</option>
        <option value="custom">📌 ${t('evTypeCustom')}</option>
      </select>
      <input type="time" id="ev-time" step="60" oninput="suggestEngineHours()" onchange="suggestEngineHours()">
      <label class="ev-nextday" title="${esc(t('evNextDayHint'))}"><input type="checkbox" id="ev-nextday" onchange="suggestEngineHours()"> ${t('evNextDay')}</label>
    </div>
    <div class="ev-form-row hidden" id="ev-engine-row">
      <div class="engine-state-toggle">
        <label><input type="radio" name="ev-engine-state-radio" value="on" checked onchange="_engStateManual=true;suggestEngineHours()"> ▶ ${t('engineStarted')}</label>
        <label><input type="radio" name="ev-engine-state-radio" value="off" onchange="_engStateManual=true;suggestEngineHours()"> ■ ${t('engineStopped')}</label>
      </div>
      <input type="number" id="ev-engine-hours" placeholder="${t('hourMeter')||'Hour meter'}" step="0.1" min="0" oninput="this.dataset.auto=''">
    </div>
    <input type="text" id="ev-detail" placeholder="${t('evDetail')}" class="w-full"
      onkeydown="if(event.key==='Enter'){event.preventDefault();saveEvent('${fn}')}">
    <textarea id="ev-note-input" placeholder="${t('evNote')}" rows="2"></textarea>
    <div class="ev-form-row">
      <span class="btn btn-sm btn-blue" id="ev-save-btn" onclick="saveEvent('${fn}')" class="gap-sm">▶ ${t('evSave')}</span>
      <span class="btn btn-sm" onclick="hideAddEvent()">${t('evCancel')}</span>
    </div>
  </div></div>`;

  // ── Day-log notes ──
  h+=`<div class="card">
    <div class="card-title">${t('logNote')}</div>
    <div class="log-note-wrap">
      <textarea class="log-note-area" id="log-note" placeholder="${t('logNotePlaceholder')}" rows="3" oninput="markLogNoteDirty()">${stats&&stats.logNote?esc(stats.logNote):''}</textarea>
      <div class="log-note-bar"><span class="btn btn-sm btn-blue log-note-save" id="log-note-save" onclick="saveLogNote('${fn}')">✓</span></div>
    </div>
  </div>`;

  h+='<div id="wx-panel"></div>';

  // ── Sentence coverage ──
  if(stats&&stats.sentenceTypeCounts){
    const expected=['RMC','GGA','VTG','GSA','HDG','HDM','HDT','RSA','MWV','MWD','VWR','DBT','DBS','DPT','XDR','RPM','MTW','MTA','XTE','APB','DSC','VDM','VDO','SKAIS'];
    h+=`<div class="card"><div class="card-title">${t('sentenceCoverage')} — ${(stats.totalLines||0).toLocaleString(numLocale())} ${t('totalLines')}</div><div class="cov-wrap">`;
    for(const st of expected){
      const n=stats.sentenceTypeCounts[st]||0;
      h+=`<span class="cov-tag${n?'  active':''}">${st}${n?'<span class="cov-n">'+n.toLocaleString(numLocale())+'</span>':''}</span>`;
    }
    // Extra types not in expected
    const extras=Object.keys(stats.sentenceTypeCounts).filter(k=>!expected.includes(k)).sort();
    for(const st of extras){
      h+=`<span class="cov-tag active">${st}<span class="cov-n">${stats.sentenceTypeCounts[st].toLocaleString(numLocale())}</span></span>`;
    }
    h+=`</div></div>`;
  }

  h+=`<div class="card no-print">
    <div class="chips" id="detail-chips"></div>
    <div class="nmea-toolbar">
      <input type="text" id="fi" placeholder="${t('filterPlaceholder')}" enterkeyhint="search"
        onkeydown="if(event.key==='Enter'){event.preventDefault();applyF('${fn}')}"
        oninput="debouncedFilter('${fn}')">
      <select id="ln" onchange="applyF('${fn}')">
        <option value="50" ${P.logLines===50?'selected':''}>50</option><option value="100" ${P.logLines===100?'selected':''}>100</option><option value="200" ${P.logLines===200?'selected':''}>200</option>
        <option value="500" ${P.logLines===500?'selected':''}>500</option><option value="0" ${P.logLines===0?'selected':''}>All</option>
      </select>
      <span class="btn btn-sm btn-blue" onclick="applyF('${fn}')">Filter</span>
      <span class="btn btn-sm" id="ar-btn" class="auto-btn" onclick="toggleAuto('${fn}')">⟳ ${t('off')}</span>
    </div>
    <div class="nmea-info" id="log-info"></div>
    <div class="log-view" id="log-content"></div>
  </div>`;

  el.innerHTML=h;
  if(stats&&stats.track&&stats.track.length>0) renderMap(stats.track, stats.events, stats.shallowest);
  if(logData) renderLog(logData);
  loadChips();
  if(stats&&stats.weatherIntervals&&stats.weatherIntervals.length>0&&stats.startTime){
    fetchIntervalWeather(fn);
  }
  // Preload replay data in background so slider is ready immediately
  if(stats&&stats.trackPoints>0){
    rpBarPreload(fn);
    loadCrewOnBoard(fn);
  }
});}

/**
 * Load and render the crew-on-board checklist for this specific log/day.
 * Local-only (no cross-plugin bridge), so — unlike polar performance —
 * this loads eagerly rather than behind a button.
 */
async function loadCrewOnBoard(fn){
  const body=document.getElementById('crew-onboard-body');
  if(!body) return;
  try{
    const [crew,ef]=await Promise.all([
      api('/api/crew'),
      api('/api/logs/'+encodeURIComponent(fn)+'/events')
    ]);
    if(!crew.members.length){
      body.innerHTML=`<span style="color:var(--muted);font-size:.85em">${t('crewNoMembers')||'Nog geen bemanningsleden — voeg ze toe via het Crew-tabblad.'}</span>`;
      return;
    }
    const onBoard=new Set(ef.crewOnBoard||[]);
    body.innerHTML=crew.members.map(m=>{
      const icon=CREW_ICONS[m.role]||'⛵';
      return `<label class="crew-onboard-item">
        <input type="checkbox" value="${m.id}" ${onBoard.has(m.id)?'checked':''}>
        ${icon} ${esc(m.name)}
      </label>`;
    }).join('')+
    `<div style="margin-top:8px"><span class="btn btn-sm btn-blue" onclick="saveCrewOnBoard('${fn}')">${t('save')||'Opslaan'}</span></div>`;
  }catch(e){
    body.innerHTML=`<span style="color:var(--red);font-size:.85em">${t('error')||'Fout'}: ${e.message}</span>`;
  }
}
async function saveCrewOnBoard(fn){
  const body=document.getElementById('crew-onboard-body');
  const ids=Array.from(body.querySelectorAll('input[type=checkbox]:checked')).map(cb=>cb.value);
  try{
    await postApi('/api/logs/'+encodeURIComponent(fn)+'/events',{action:'setCrew',ids});
    toast('👥 ✓','ok',2000);
  }catch(e){toast('Error: '+e.message,'err');}
}

/**
 * On-demand polar-performance lookup — calls the logger's own
 * /polarperf endpoint, which in turn bridges to signalk-polar-performance
 * if that plugin is installed. Lazy (button-triggered) because the cross-
 * plugin HTTP call adds latency and most users won't have that plugin.
 */
/** Human-readable text per polarperf failure reason — see
 *  computePolarPerformance() in index.js for what sets each one. */
const POLARPERF_REASON_TEXT = {
  plugin_unreachable: 'polarPerfReasonUnreachable',
  no_combos: 'polarPerfReasonNoCombos',
  no_active_combo: 'polarPerfReasonNoActiveCombo',
  empty_table: 'polarPerfReasonEmptyTable',
  table_all_empty: 'polarPerfReasonTableAllEmpty',
  no_log_wind_data: 'polarPerfReasonNoLogWind',
  insufficient_overlap: 'polarPerfReasonInsufficientOverlap',
  stats_unavailable: 'polarPerfReasonStatsUnavailable',
  exception: 'polarPerfReasonException'
};
async function loadPolarPerf(fn){
  const body=document.getElementById('polarperf-body');
  if(!body) return;
  body.innerHTML=`<span style="color:var(--muted);font-size:.85em">${t('loading')||'Laden…'}</span>`;
  try{
    const r=await api('/api/logs/'+encodeURIComponent(fn)+'/polarperf');
    if(!r||!r.available){
      const reasonKey=POLARPERF_REASON_TEXT[r&&r.reason]||null;
      let msg=reasonKey?t(reasonKey):(t('polarPerfUnavailable')||'signalk-polar-performance niet gevonden, of onvoldoende overlappende data.');
      // Fill in specifics where useful for debugging
      if(r&&r.reason==='insufficient_overlap') msg+=` (${r.usable}/${r.totalPoints})`;
      body.innerHTML=`<span style="color:var(--muted);font-size:.85em">${esc(msg)}</span>`;
      return;
    }
    const pctColor=r.avgPct>=90?'var(--green)':r.avgPct>=75?'var(--orange)':'var(--red)';
    body.innerHTML=`
      <div style="display:flex;align-items:baseline;gap:8px">
        <span style="font-size:1.6em;font-weight:600;color:${pctColor};font-family:var(--font-mono)">${r.avgPct}%</span>
        <span style="font-size:.85em;color:var(--muted)">${t('polarPerfOf')||'van'} "${r.comboLabel}"</span>
      </div>
      <div style="font-size:.75em;color:var(--muted);margin-top:2px">${r.samples} ${t('polarPerfSamples')||'meetpunten vergeleken'}</div>`;
  }catch(e){
    body.innerHTML=`<span style="color:var(--red);font-size:.85em">${t('error')||'Fout'}: ${esc(e.message)}</span>`;
  }
}

function rpBarPreload(fn) {
  // Reset state for this log
  rpBarStop();
  RP.frames=[]; RP.idx=0; RP.loaded=false; RP.fn=fn;
  RP.marker=null; RP.polyDone=null;

  api('/api/logs/' + encodeURIComponent(fn) + '/replay').then(data => {
    RP.frames = data.frames || [];
    RP.fn = fn;
    RP.loaded = true;
    if (!RP.frames.length) return;

    // Wire up slider
    const slider = document.getElementById('rp-bar-slider');
    if (slider) {
      slider.disabled = false;
      slider.max = RP.frames.length - 1;
      slider.addEventListener('input', e => {
        rpBarStop();
        rpBarRenderFrame(+e.target.value);
      });
    }

    // Time labels
    const t0 = document.getElementById('rp-bar-t0');
    const t1 = document.getElementById('rp-bar-t1');
    if (t0) t0.textContent = fmtHM(new Date(RP.frames[0].t).toISOString());
    if (t1) t1.textContent = fmtHM(new Date(RP.frames[RP.frames.length-1].t).toISOString());

    // Add done-track polyline
    if (leafletMap) {
      RP.polyDone = L.polyline([], { color:'#fff', opacity:0.7, weight:3 }).addTo(leafletMap);
    }

    rpBarRenderFrame(0);
  }).catch(e => {
    // Silently fail — replay is optional enhancement
    const btn = document.getElementById('rp-bar-play');
    if (btn) btn.title = 'Replay: ' + e.message;
  });
}/** Render a stat grid item with label, value, and optional unit. */
function sg(label,val,unit){
  const display=(val!==null&&val!==undefined)?nfAuto(val):'—';
  return `<div class="sg-item"><div class="sg-label">${label}</div><div class="sg-val">${display}${unit?'<span class="sg-unit">'+unit+'</span>':''}</div></div>`;
}
function sgSec(title){return `<div class="sg-section">${title}</div>`;}

// ── Template helpers (DRY) ───────────────────────────
/** Open a card container with optional title. */
function cardOpen(title){
  return `<div class="card">${title?'<div class="card-title">'+title+'</div>':''}`; 
}
function cardClose(){return `</div>`;}
function addBar(label,onclick){
  return `<div class="ev-add-bar"><span class="btn btn-sm btn-blue" onclick="${onclick}">+ ${label}</span></div>`;
}
/** Render an orange warning card with title and optional detail text. */
function warningCard(title,detail){
  return `<div class="card warning-card"><div class="warning-title">⚠ ${title}</div>${detail?'<div class="warning-detail">'+detail+'</div>':''}</div>`;
}

/* ════════════════════════════════════════════════════
   WEATHER + SEA STATE
   ════════════════════════════════════════════════════ */
async function fetchIntervalWeather(fn){
  const panel=document.getElementById('wx-panel');
  if(!panel)return;
  panel.innerHTML=`<div class="card"><div class="wx-loading">${t('fetchingWeather')}</div></div>`;

  let hours;
  try{
    hours=await api('/api/logs/'+fn+'/weather');
  }catch(e){console.error('Weather fetch error:',e);hours=[];}

  if(!hours||!hours.length){panel.innerHTML=`<div class="card"><div class="empty">${t('noWeather')}</div></div>`;return;}

  let html=`<div class="card"><div class="card-title">${t('weatherTitle')}</div><div class="wx-scroll"><table class="wx-table">`;
  html+=`<tr><th>${t('wxHour')}</th><th></th><th>${t('wxWeather')}</th><th>${t('wxTemp')}</th><th>${t('wxWind')}</th><th>${t('wxGusts')}</th><th>${t('wxWave')}</th>`;
  const hasMeasured=hours.some(w=>w.measuredTWS!==null||w.measuredTemp!==null||w.measuredTWD!=null);
  if(hasMeasured) html+=`<th>${t('wxMeasured')}</th><th>${t('wxDelta')}</th>`;
  html+='</tr>';

  for(const w of hours){
    const [icon,desc]=wmo(w.code);
    const timeLabel=String(w.hour).padStart(2,'0')+':00';
    const windDirStr=w.windDir!==null?windArrow(w.windDir):'';
    let waveStr='—';
    if(w.waveH!==null){
      waveStr=`${nf(w.waveH,1)}m`;
      if(w.wavePer!==null) waveStr+=` ${nf(w.wavePer,0)}s`;
      if(w.waveDir!==null) waveStr+=` ${windArrow(w.waveDir)}`;
    }
    html+=`<tr>
      <td class="nowrap">${timeLabel}</td>
      <td><span class="wx-icon">${icon}</span></td>
      <td><span class="wx-desc">${desc}</span></td>
      <td class="wx-temp">${w.temp!==null?nf(cvtTemp(w.temp),1)+uTemp():'—'}</td>
      <td class="wx-wind">${w.wind!==null?Math.round(cvtWind(w.wind))+uWind()+' '+windDirStr:'—'}</td>
      <td class="wx-gust">${w.gust!==null&&w.gust>0?Math.round(cvtWind(w.gust))+uWind():'—'}</td>
      <td class="wx-wave">${waveStr}</td>`;
    if(hasMeasured){
      let measStr='';
      if(w.measuredTWS!==null) measStr+=`${nf(cvtWind(w.measuredTWS),1)}${uWind()}`;
      if(w.measuredTWD!=null) measStr+=(measStr?' ':'')+windArrow(w.measuredTWD);
      if(w.measuredTemp!==null) measStr+=(measStr?' · ':'')+`${nf(cvtTemp(w.measuredTemp),1)}${uTemp()}`;
      html+=`<td class="wx-meas">${measStr||'—'}</td>`;
      let diffStr='';
      if(w.measuredTWS!==null&&w.wind!==null){
        const d=cvtWind(w.measuredTWS)-cvtWind(w.wind);const cls=d>0?'wx-diff-pos':'wx-diff-neg';
        diffStr+=`<span class="${cls}">${d>0?'+':''}${nf(d,1)}${uWind()}</span>`;
      }
      if(w.measuredTemp!==null&&w.temp!==null){
        const d=cvtTemp(w.measuredTemp)-cvtTemp(w.temp);const cls=d>0?'wx-diff-pos':'wx-diff-neg';
        diffStr+=(diffStr?' · ':'')+`<span class="${cls}">${d>0?'+':''}${nf(d,1)}${uTemp()}</span>`;
      }
      html+=`<td>${diffStr||'—'}</td>`;
    }
    html+='</tr>';
  }
  html+='</table></div>';
  html+=`<div class="wx-note">${t('wxSource')}</div></div>`;
  panel.innerHTML=html;
}

function windArrow(deg){
  if(deg===null||deg===undefined)return'';
  const arrows=['↓','↙','←','↖','↑','↗','→','↘'];
  return arrows[Math.round(deg/45)%8];
}

/* ════════════════════════════════════════════════════
   LEAFLET MAP
   ════════════════════════════════════════════════════ */
function destroyMap(){if(leafletMap){leafletMap.remove();leafletMap=null;}}

/** Toggle map card between default height and 1:1 square (full width). */
// ── Replay ────────────────────────────────────────────────────────────────
/**
 * Open full-screen replay overlay.
 * Fetches /api/logs/:fn/replay (1Hz merged frames), then renders:
 *  - Leaflet map with track + moving boat marker
 *  - Time slider
 *  - Instrument panel (SOG, STW, TWS, AWS, TWA, AWA, Depth, COG)
 *  - Play / pause with 1×, 5×, 30× speed
 */
function openReplay(fn) {
  document.querySelectorAll('.chart-overlay').forEach(el => el.remove());

  const overlay = document.createElement('div');
  overlay.className = 'chart-overlay replay-overlay';
  overlay.innerHTML = `
    <div class="chart-overlay-header">
      <span class="btn btn-sm" id="rp-back">← ${t('back')||'Back'}</span>
      <span style="font-weight:500;flex:1;padding-left:8px">▶ Replay — ${fn.replace('nmea0183_','').replace('.log','')}</span>
      <span id="rp-status" style="font-size:.8em;color:var(--muted)">Loading…</span>
    </div>
    <div class="rp-map-wrap"><div id="rp-map"></div></div>
    <div class="rp-instruments">
      <div class="rp-inst"><div class="rp-label">SOG</div><div class="rp-val" id="ri-sog">—</div><div class="rp-sub">STW <span id="ri-stw">—</span></div></div>
      <div class="rp-inst"><div class="rp-label">AWA</div><div class="rp-val rp-awa" id="ri-awa">—</div><div class="rp-sub">TWA <span id="ri-twa">—</span></div></div>
      <div class="rp-inst"><div class="rp-label">AWS</div><div class="rp-val" id="ri-aws">—</div><div class="rp-sub">TWS <span id="ri-tws">—</span></div></div>
      <div class="rp-inst"><div class="rp-label">Diepte</div><div class="rp-val" id="ri-depth">—</div><div class="rp-sub">COG <span id="ri-cog">—</span></div></div>
    </div>
    <div class="rp-controls">
      <div class="rp-time-row">
        <span id="rp-t0" class="rp-t0">—</span>
        <input type="range" id="rp-slider" min="0" max="1000" value="0" step="1" style="flex:1">
        <span id="rp-t1" class="rp-t1">—</span>
        <span id="rp-tnow" class="rp-tnow">—</span>
      </div>
      <div class="rp-btn-row">
        <button class="btn btn-sm" id="rp-play">▶</button>
        <button class="btn btn-sm rp-speed" id="rp-s1">1×</button>
        <button class="btn btn-sm rp-speed active" id="rp-s5">5×</button>
        <button class="btn btn-sm rp-speed" id="rp-s30">30×</button>
        <button class="btn btn-sm rp-speed" id="rp-s60">60×</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  // ── Module-level state (all vars declared before any use) ──────────
  let rpMap = null, rpMarker = null, rpPolyDone = null, rpPolyAll = null;
  let frames = [], frameIdx = 0, speed = 5, playing = false, timer = null;

  // ── Helper: format epoch ms using app's own timezone settings ────
  function fmtT(ms) {
    // Use the app's fmtHM which already handles P.tz / P.tzCustom
    // Just add seconds manually
    const iso = new Date(ms).toISOString();
    const base = fmtHM(iso); // returns HH:MM in correct timezone
    const secs = new Date(ms).getUTCSeconds().toString().padStart(2,'0');
    // If fmtHM returned HH:MMZ strip the Z and add seconds
    return base.replace('Z','') + ':' + secs;
  }

  // ── Render a single frame ─────────────────────────────────────────
  function renderFrame(idx) {
    if (!frames.length) return;
    frameIdx = Math.max(0, Math.min(frames.length - 1, Math.round(idx)));
    const f = frames[frameIdx];
    const slider = document.getElementById('rp-slider');
    if (slider) slider.value = Math.round(frameIdx / (frames.length - 1) * 1000);
    const tnow = document.getElementById('rp-tnow');
    if (tnow) tnow.textContent = fmtT(f.t);

    const fmt1 = v => v != null ? nf((+v),1) : '—';
    const fmt0 = v => v != null ? Math.round(+v) + '°' : '—';
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };

    set('ri-sog', fmt1(f.sog) + ' kn');
    set('ri-stw', fmt1(f.stw) + ' kn');
    set('ri-awa', fmt0(f.awa));
    set('ri-twa', fmt0(f.twa));
    set('ri-aws', fmt1(f.aws) + ' kn');
    set('ri-tws', fmt1(f.tws) + ' kn');
    set('ri-depth', f.depth != null ? nf((+f.depth),1) + ' m' : '—');
    set('ri-cog', f.cog != null ? Math.round(+f.cog) + '°' : '—');

    const awaEl = document.getElementById('ri-awa');
    if (awaEl && f.awa != null) awaEl.style.color = +f.awa >= 0 ? '#22c55e' : '#f87171';

    if (rpMap && f.lat && f.lon) {
      if (rpMarker) rpMarker.setLatLng([f.lat, f.lon]);
      if (rpPolyDone) {
        // Only update every 5 frames for performance
        if (frameIdx % 5 === 0 || frameIdx === frames.length - 1) {
          const pts = frames.slice(0, frameIdx + 1)
            .filter(x => x.lat && x.lon).map(x => [x.lat, x.lon]);
          rpPolyDone.setLatLngs(pts);
        }
      }
    }
  }

  // ── Play / stop using setInterval (reliable on iOS) ────────────────
  function doStop() {
    playing = false;
    if (timer) { clearInterval(timer); timer = null; }
    const btn = document.getElementById('rp-play');
    if (btn) btn.textContent = '▶';
  }

  function doPlay() {
    if (!frames.length) return;
    if (playing) return;
    playing = true;
    const btn = document.getElementById('rp-play');
    if (btn) btn.textContent = '⏸';
    // 100ms interval: advance by speed frames per real second → speed/10 frames per tick
    timer = setInterval(() => {
      if (!playing) { clearInterval(timer); timer = null; return; }
      const next = frameIdx + speed / 10;
      if (next >= frames.length - 1) { renderFrame(frames.length - 1); doStop(); return; }
      renderFrame(next);
    }, 100);
  }

  // ── Event listeners ───────────────────────────────────────────────
  document.getElementById('rp-back').addEventListener('click', () => {
    doStop();
    overlay.remove();
    if (rpMap) { try { rpMap.remove(); } catch(e){} rpMap = null; }
  });

  document.getElementById('rp-play').addEventListener('click', () => {
    if (playing) doStop(); else doPlay();
  });

  document.getElementById('rp-slider').addEventListener('input', e => {
    doStop();
    renderFrame(Math.round(+e.target.value / 1000 * (frames.length - 1)));
  });

  ['rp-s1','rp-s5','rp-s30','rp-s60'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    const s = parseInt(id.replace('rp-s',''));
    el.addEventListener('click', () => {
      speed = s;
      document.querySelectorAll('.rp-speed').forEach(b => b.classList.remove('active'));
      el.classList.add('active');
    });
  });

  // ── Draw track on map ─────────────────────────────────────────────
  function drawTrack(latLngs) {
    if (!rpMap || !latLngs.length) return;
    rpPolyAll  = L.polyline(latLngs, { color:'#2dd4bf', opacity:0.22, weight:3 }).addTo(rpMap);
    rpPolyDone = L.polyline([], { color:'#2dd4bf', opacity:0.9, weight:3 }).addTo(rpMap);
    rpMap.fitBounds(rpPolyAll.getBounds(), { padding:[20,20] });
    const icon = L.divIcon({ className:'', html:
      '<div style="width:14px;height:14px;border-radius:50%;background:#2dd4bf;border:2px solid #fff;box-shadow:0 0 0 3px rgba(45,212,191,.4)"></div>',
      iconSize:[14,14], iconAnchor:[7,7] });
    rpMarker = L.marker(latLngs[0], { icon, zIndexOffset:1000 }).addTo(rpMap);
  }

  // ── Init Leaflet (two rAF to ensure overlay is painted) ───────────
  let pendingLatLngs = null;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (typeof L === 'undefined') return;
    rpMap = L.map('rp-map', { zoomControl:true, attributionControl:false,
      dragging:!L.Browser.mobile, tap:false });
    L.tileLayer('/tiles/osm/{z}/{x}/{y}.png', { maxZoom:17 }).addTo(rpMap);
    L.tileLayer('/tiles/seamark/{z}/{x}/{y}.png',
      { maxZoom:17, opacity:0.6 }).addTo(rpMap);
    if (pendingLatLngs) { drawTrack(pendingLatLngs); pendingLatLngs = null; renderFrame(0); }
  }));

  // ── Fetch data ────────────────────────────────────────────────────
  api('/api/logs/' + encodeURIComponent(fn) + '/replay').then(data => {
    frames = data.frames || [];
    if (!frames.length) { document.getElementById('rp-status').textContent = 'No data'; return; }
    document.getElementById('rp-status').textContent = frames.length + ' s';
    document.getElementById('rp-t0').textContent = fmtHM(new Date(frames[0].t).toISOString());
    document.getElementById('rp-t1').textContent = fmtHM(new Date(frames[frames.length-1].t).toISOString());
    const latLngs = frames.filter(f => f.lat && f.lon).map(f => [f.lat, f.lon]);
    if (rpMap) { drawTrack(latLngs); renderFrame(0); }
    else { pendingLatLngs = latLngs; }
  }).catch(e => {
    const el = document.getElementById('rp-status');
    if (el) el.textContent = 'Error: ' + e.message;
  });
}

function toggleMapExpand(){
  const card=document.getElementById('map-card');
  const btn=card?card.querySelector('.map-toggle-btn'):null;
  if(!card) return;
  const expanded=card.classList.toggle('map-expanded');
  if(btn) btn.textContent=expanded?'⤡':'⤢';
  // Leaflet needs an invalidateSize after a container resize
  if(leafletMap) setTimeout(()=>leafletMap.invalidateSize(),200);
}

/** Render Leaflet map with GPS track, events, shallowest point, and optional SOG heatmap. */
function renderMap(track, events, shallowest){
  if(typeof L==='undefined') return;   // Leaflet not loaded: show the page without a map instead of crashing
  document.documentElement.style.setProperty('--map-h',P.mapHeight||'45vh');
  leafletMap=L.map('map',{zoomControl:true,attributionControl:false,dragging:!L.Browser.mobile,tap:false});
  L.control.attribution({prefix:false,position:'bottomright'}).addTo(leafletMap);
  L.tileLayer('/tiles/osm/{z}/{x}/{y}.png',{attribution:'© OSM',maxZoom:18}).addTo(leafletMap);
  if(P.seaMap) L.tileLayer('/tiles/seamark/{z}/{x}/{y}.png',{maxZoom:18,opacity:.8}).addTo(leafletMap);

  const coords=track.map(p=>[p.lat,p.lon]);
  const poly=L.polyline(coords,{color:'#2dd4bf',weight:3,opacity:.85}).addTo(leafletMap);

  const sogPts=track.filter(p=>p.sog!==null);
  if(sogPts.length>10){
    const mx=sogPts.reduce((m,p)=>p.sog>m?p.sog:m,1);
    for(let i=1;i<coords.length;i++){
      const sog=track[i].sog;
      if(sog!==null){
        const r=Math.min(sog/mx,1);
        L.polyline([coords[i-1],coords[i]],{
          color:`rgb(${0|79+r*176},${0|195-r*112},${0|247-r*167})`,weight:3,opacity:.85
        }).addTo(leafletMap);
      }
    }
  }

  L.circleMarker(coords[0],{radius:7,color:'#22c55e',fillColor:'#22c55e',fillOpacity:1,weight:0})
    .bindPopup(`<b>${t('start')}</b><br>${fmtTime(track[0].time)}`).addTo(leafletMap);
  L.circleMarker(coords[coords.length-1],{radius:7,color:'#f87171',fillColor:'#f87171',fillOpacity:1,weight:0})
    .bindPopup(`<b>${t('end')}</b><br>${fmtTime(track[track.length-1].time)}`).addTo(leafletMap);

  // Shallowest point marker
  if(shallowest&&shallowest.lat&&shallowest.lon){
    L.circleMarker([shallowest.lat,shallowest.lon],{radius:7,color:'#ffa726',fillColor:'#ffa726',fillOpacity:1,weight:2,className:'shallow-marker'})
      .bindPopup(`<b>⚓ ${t('shallowest')}</b><br>${cvtDepth(shallowest.depth)} ${uDepth()}<br>${fmtHM(shallowest.time)}`).addTo(leafletMap);
  }

  if(events&&events.length>0){
    const evColors={engine:'#f59e0b',course:'#7dd3fc',wind:'#a78bfa',battery:'#f87171',hazard:'#f87171',sighting:'#22c55e',vhf:'#2dd4bf',dsc:'#ec4899',note:'#888',custom:'#f59e0b'};
    for(const ev of events){
      if(!ev.time)continue;
      const col=evColors[ev.type]||'#f59e0b';
      const icon=evIcon(ev);
      let evLat=null,evLon=null;
      // Use event's own position if available (e.g. DSC calls)
      if(ev.lat&&ev.lon){evLat=ev.lat;evLon=ev.lon;}
      else{
        // Fall back to closest track point by time
        const evTime=new Date(ev.time).getTime();
        let closest=null,minDt=Infinity;
        for(const pt of track){if(!pt.time)continue;const dt=Math.abs(new Date(pt.time).getTime()-evTime);if(dt<minDt){minDt=dt;closest=pt;}}
        if(closest&&minDt<300000){evLat=closest.lat;evLon=closest.lon;}
      }
      if(evLat!==null&&evLon!==null){
        const marker=ev.type==='dsc'
          ? L.circleMarker([evLat,evLon],{radius:8,color:col,fillColor:col,fillOpacity:.9,weight:3})
          : L.circleMarker([evLat,evLon],{radius:6,color:col,fillColor:col,fillOpacity:.9,weight:2});
        marker.bindPopup(`<b>${icon} ${fmtHM(ev.time)}</b><br>${esc(evText(ev))}${ev.note?'<br><i>'+esc(ev.note)+'</i>':''}`).addTo(leafletMap);
      }
    }
  }

  _mapFitBounds=poly.getBounds().pad(.1);
  leafletMap.fitBounds(_mapFitBounds);
}

/* ════════════════════════════════════════════════════
   LOG VIEWER
   ════════════════════════════════════════════════════ */
function renderLog(data){
  const info=document.getElementById('log-info');
  const box=document.getElementById('log-content');
  if(!data){box.innerHTML=`<div class="empty">${t('errorLoading')}</div>`;return;}
  info.textContent=data.filter
    ? t('linesOfFiltered',data.returnedLines.toLocaleString(numLocale()),data.totalLines.toLocaleString(numLocale()),data.filter)
    : t('linesOf',data.returnedLines.toLocaleString(numLocale()),data.totalLines.toLocaleString(numLocale()));
  if(!data.lines.length){box.innerHTML=`<div class="empty">${t('noResults')}</div>`;return;}
  // Build HTML in chunks to avoid blocking main thread on large logs
  const chunks=[];
  for(let i=0;i<data.lines.length;i++){
    chunks.push('<div class="ll">');
    chunks.push(colorize(data.lines[i]));
    chunks.push('</div>');
  }
  box.innerHTML=chunks.join('');
  box.scrollTop=box.scrollHeight;
}

const debouncedFilter=debounce((fn)=>applyF(fn),300);
async function applyF(fn){
  const filter=document.getElementById('fi').value;
  const lines=parseInt(document.getElementById('ln').value)||0;
  try{
    let u='/api/logs/'+fn+'?lines='+lines;
    if(filter)u+='&filter='+encodeURIComponent(filter);
    renderLog(await api(u));
  }catch(e){console.error(e);}
}

function toggleAuto(fn){
  const btn=document.getElementById('ar-btn');
  if(autoRefresh){stopAuto();btn.textContent='⟳ '+t('off');btn.classList.remove('btn-green');}
  else{btn.textContent='⟳ '+t('on');btn.classList.add('btn-green');
    autoRefresh=setInterval(()=>{applyF(fn);loadChips();},(P.autoRefreshSec||3)*1000);}
}
function stopAuto(){if(autoRefresh){clearInterval(autoRefresh);autoRefresh=null;}}

/* ── Export panel ── */
let _expBase='';
function toggleExport(){
  const p=document.getElementById('export-panel');
  if(p) p.classList.toggle('open');
}
function updateGpxUrl(){
  const el=document.getElementById('exp-gpx');
  if(!el||!_expBase)return;
  const ais=document.getElementById('exp-ais');
  const ev=document.getElementById('exp-ev');
  const params=['lang='+curLang];
  if(ais&&ais.checked) params.push('ais=1');
  if(ev&&!ev.checked) params.push('events=0');
  el.href=_expBase+(params.length?'?'+params.join('&'):'');
}

/** Update the download link based on Raw checkbox state. */
function updateDownloadUrl(fn){
  const el=document.getElementById('exp-download');
  const raw=document.getElementById('exp-raw');
  if(!el) return;
  const base='/api/logs/'+encodeURIComponent(fn)+'/download';
  el.href=raw&&raw.checked?base+'?raw=1':base;
}

/* ════════════════════════════════════════════════════
   MINI CHARTS
   ════════════════════════════════════════════════════ */

/**
 * Render SVG polyline chart from a data series.
 * @param {Array} s1 - Primary series [{t, v}]
 * @param {Array} s2 - Secondary series [{t, v}] (optional)
 * @param {string} c1 - Color for series 1
 * @param {string} c2 - Color for series 2
 * @param {number} w - Width
 * @param {number} h - Height
 * @param {boolean} invertY - Invert Y axis (for depth: deeper = lower on screen)
 */
function svgChart(s1, s2, c1, c2, w, h, invertY, symmetric) {
  if (!s1 || !s1.length) return `<svg viewBox="0 0 ${w} ${h}" class="chart-canvas"><text x="${w/2}" y="${h/2}" text-anchor="middle" font-size="10" fill="var(--muted)">No data</text></svg>`;
  const pad = 4;
  const ew = w - pad * 2, eh = h - pad * 2;

  // Clip both series to shared time window
  const tStart1 = new Date(s1[0].t).getTime();
  const tEnd1   = new Date(s1[s1.length-1].t).getTime();
  const tStart2 = s2 && s2.length ? new Date(s2[0].t).getTime() : tStart1;
  const tEnd2   = s2 && s2.length ? new Date(s2[s2.length-1].t).getTime() : tEnd1;
  const tMinFinal = Math.max(tStart1, tStart2);
  const tMaxFinal = Math.min(tEnd1, tEnd2);
  const useShared = tMaxFinal > tMinFinal;
  const tF = useShared ? tMinFinal : tStart1;
  const tT = useShared ? tMaxFinal : tEnd1;
  const tRange = tT - tF || 1;

  const clip1 = useShared ? s1.filter(p => { const t = new Date(p.t).getTime(); return t >= tF && t <= tT; }) : s1;
  const clip2 = useShared && s2 ? s2.filter(p => { const t = new Date(p.t).getTime(); return t >= tF && t <= tT; }) : (s2 || []);

  const all = [...clip1, ...clip2];
  if (!all.length) return `<svg viewBox="0 0 ${w} ${h}" class="chart-canvas"><text x="${w/2}" y="${h/2}" text-anchor="middle" font-size="10" fill="var(--muted)">No data</text></svg>`;
  const allV = all.map(p => p.v);
  let minV = Math.min(...allV), maxV = Math.max(...allV);

  // Symmetric: force Y-axis to be symmetric around 0 (for wind angle charts)
  if (symmetric) {
    const absMax = Math.max(Math.abs(minV), Math.abs(maxV), 30); // min ±30°
    minV = -absMax; maxV = absMax;
  }
  const range = maxV - minV || 1;

  function toPoints(series) {
    if (!series || !series.length) return '';
    return series.map(p => {
      const x = pad + ((new Date(p.t).getTime() - tF) / tRange) * ew;
      const yRaw = (p.v - minV) / range;
      const y = invertY ? pad + yRaw * eh : pad + (1 - yRaw) * eh;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    }).join(' ');
  }

  // Zero line for symmetric charts — theme-adaptive, drawn before data
  let extras = '';
  if (symmetric) {
    const yZero = pad + (1 - (0 - minV) / range) * eh;
    // SB (green) bar: from top to zero, 2px on left edge
    extras += `<rect x="${pad-2}" y="${pad}" width="2" height="${(yZero-pad).toFixed(1)}" fill="rgba(76,175,80,.6)"/>`;
    // BB (red) bar: from zero to bottom
    extras += `<rect x="${pad-2}" y="${yZero.toFixed(1)}" width="2" height="${(pad+eh-yZero).toFixed(1)}" fill="rgba(229,57,53,.6)"/>`;
    // Zero line — use currentColor so it adapts to SVG context
    extras += `<line x1="${pad}" y1="${yZero.toFixed(1)}" x2="${pad+ew}" y2="${yZero.toFixed(1)}" stroke="currentColor" stroke-opacity=".4" stroke-width="1.5"/>`;
  }

  let paths = extras;
  paths += `<polyline points="${toPoints(clip1)}" fill="none" stroke="${c1}" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/>`;
  if (clip2 && clip2.length) {
    paths += `<polyline points="${toPoints(clip2)}" fill="none" stroke="${c2}" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" stroke-dasharray="3,2"/>`;
  }
  return `<svg viewBox="0 0 ${w} ${h}" class="chart-canvas" preserveAspectRatio="none">${paths}</svg>`;
}

/** Render the four mini chart cards below the navigation stats. */
function renderMiniCharts(stats, fn) {
  if (!stats) return '';
  const s = stats;
  const hasSeries = s => s && s.length > 1;
  const charts = [
    {
      id: 'wind-speed', label: t('wind')||'Wind',
      s1: s.twsSeries, s2: s.awsSeries,
      c1: 'var(--blue)', c2: 'var(--orange)',
      l1: 'TWS', l2: 'AWS', invertY: false,
      unit: uWind()
    },
    {
      id: 'wind-angle', label: t('windAngle')||'Wind angle',
      s1: s.twaSeries, s2: s.awaSeries,
      c1: 'var(--purple)', c2: 'var(--cyan,#7dd3fc)',
      l1: 'TWA', l2: 'AWA', invertY: false, symmetric: true,
      unit: '°'
    },
    {
      id: 'speed', label: t('speed')||'Speed',
      s1: s.sogSeries, s2: s.stwSeries,
      c1: 'var(--green)', c2: 'var(--orange)',
      l1: 'SOG', l2: 'STW', invertY: false,
      unit: uSpeed()
    },
    {
      id: 'depth', label: t('depth')||'Depth',
      s1: s.depthSeries, s2: null,
      c1: 'var(--cyan,#7dd3fc)', c2: null,
      l1: t('depth')||'Depth', l2: null, invertY: true,
      unit: 'm'
    }
  ];

  let h = `<div class="card"><div class="card-title">📈 ${t('charts')||'Grafieken'}</div><div class="charts-row">`;
  for (const ch of charts) {
    const hasData = hasSeries(ch.s1);
    const onclick = hasData ? `onclick="openFullChart('${fn}','${ch.id}')"` : '';
    const svg = svgChart(ch.s1, ch.s2, ch.c1, ch.c2, 200, 80, ch.invertY, ch.symmetric);
    const legend = `<div class="chart-legend">
      <span class="chart-legend-item"><span class="chart-legend-dot" style="background:${ch.c1}"></span>${ch.l1}</span>
      ${ch.l2 && hasSeries(ch.s2) ? `<span class="chart-legend-item"><span class="chart-legend-dot" style="background:${ch.c2};border:1px dashed ${ch.c2}"></span>${ch.l2}</span>` : ''}
    </div>`;
    h += `<div class="chart-card" ${onclick} title="${hasData ? 'Click to expand' : 'No data'}">
      <div class="chart-title">${ch.label}</div>
      ${svg}
      ${legend}
    </div>`;
  }
  h += '</div></div>';
  return h;
}

/** Open a full-screen interactive chart overlay.
 *  - Fetches high-res series from /api/logs/:fn/series?type=...
 *  - Canvas rendering with touch/mouse scrubbing and tooltip
 *  - Dropdown switcher between chart types
 *  - Back button removes overlay (no page navigation)
 */
function openFullChart(fn, chartId) {
  // Chart type definitions
  const CHART_TYPES = [
    { id: 'wind-speed', label: t('wind')||'Wind speed',  l1:'TWS', l2:'AWS', unit:'kn', c1:'#2dd4bf', c2:'#f59e0b' },
    { id: 'wind-angle', label: t('windAngle')||'Wind angle', l1:'TWA', l2:'AWA', unit:'°', c1:'#ce93d8', c2:'#7dd3fc', symmetric: true },
    { id: 'speed',      label: t('speed')||'Speed',      l1:'SOG', l2:'STW', unit:'kn', c1:'#22c55e', c2:'#f59e0b' },
    { id: 'depth',      label: t('depth')||'Depth',      l1:'Depth', l2:null, unit:'m', c1:'#7dd3fc', c2:null, invertY:true }
  ];

  // Remove any existing overlay
  document.querySelectorAll('.chart-overlay').forEach(el => el.remove());

  // Build overlay DOM
  const overlay = document.createElement('div');
  overlay.className = 'chart-overlay';
  overlay.innerHTML = `
    <div class="chart-overlay-header">
      <span class="btn btn-sm" id="chart-back">← ${t('back')||'Back'}</span>
      <select id="chart-type-select" class="chart-type-select">
        ${CHART_TYPES.map(c => `<option value="${c.id}"${c.id===chartId?' selected':''}>${c.label}</option>`).join('')}
      </select>
      <div class="chart-legend" id="chart-legend-full"></div>
    </div>
    <div class="chart-wrap">
      <canvas id="chart-canvas-full"></canvas>
      <div class="chart-tooltip hidden" id="chart-tooltip"></div>
    </div>
    <div class="chart-status" id="chart-status">Loading…</div>
  `;
  document.body.appendChild(overlay);

  // State
  let currentData = null;
  let activeType = chartId;
  let animFrame = null;

  // Back button
  overlay.querySelector('#chart-back').addEventListener('click', () => {
    overlay.remove();
  });

  // Type switcher — no page refresh, just reload data
  overlay.querySelector('#chart-type-select').addEventListener('change', e => {
    activeType = e.target.value;
    loadAndDraw(activeType);
  });

  // Load series data and draw
  async function loadAndDraw(type) {
    const statusEl = overlay.querySelector('#chart-status');
    statusEl.textContent = 'Loading…';
    statusEl.style.display = '';
    try {
      const data = await api('/api/logs/' + encodeURIComponent(fn) + '/series?type=' + type);
      currentData = data;
      statusEl.style.display = 'none';
      const def = CHART_TYPES.find(c => c.id === type) || CHART_TYPES[0];
      // Update legend
      const leg = overlay.querySelector('#chart-legend-full');
      leg.innerHTML = `
        <span class="chart-legend-item"><span class="chart-legend-dot" style="background:${def.c1}"></span>${data.label1} ${data.unit}</span>
        ${data.label2 ? `<span class="chart-legend-item"><span class="chart-legend-dot" style="background:${def.c2}"></span>${data.label2} ${data.unit}</span>` : ''}
      `;
      draw(data, def, null);
    } catch(e) {
      statusEl.textContent = 'Error: ' + e.message;
    }
  }

  // ── Canvas drawing ───────────────────────────────────────────────
  function draw(data, def, scrubX) {
    const canvas = overlay.querySelector('#chart-canvas-full');
    const wrap   = overlay.querySelector('.chart-wrap');
    const dpr    = window.devicePixelRatio || 1;
    const W = wrap.clientWidth;
    const H = wrap.clientHeight;
    canvas.width  = W * dpr;
    canvas.height = H * dpr;
    canvas.style.width  = W + 'px';
    canvas.style.height = H + 'px';
    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);

    const padL = 46, padR = 16, padT = 16, padB = 32;
    const pw = W - padL - padR;
    const ph = H - padT - padB;

    // Compute value range across both series
    const all = [...(data.s1||[]), ...(data.s2||[])];
    if (!all.length) {
      ctx.fillStyle = 'var(--muted,#888)';
      ctx.textAlign = 'center';
      ctx.fillText('No data', W/2, H/2);
      return;
    }
    const vals = all.map(p => p.v);
    let minV = Math.min(...vals), maxV = Math.max(...vals);
    if (minV === maxV) { minV -= 1; maxV += 1; }
    // Symmetric Y-axis: force range to be symmetric around 0 (wind angle charts)
    if (def.symmetric) {
      const absMax = Math.max(Math.abs(minV), Math.abs(maxV), 30);
      minV = -absMax; maxV = absMax;
    }
    const rangeV = maxV - minV;

    // Time range
    const tMin = new Date(all[0].t).getTime();
    const tMax = new Date(all[all.length-1].t).getTime();
    const tRange = tMax - tMin || 1;

    function xOf(t)  { return padL + ((new Date(t).getTime() - tMin) / tRange) * pw; }
    function yOf(v)  {
      const r = (v - minV) / rangeV;
      return def.invertY ? padT + r * ph : padT + (1 - r) * ph;
    }

    // Background
    ctx.fillStyle = getComputedStyle(document.body).getPropertyValue('--bg') || '#121212';
    ctx.fillRect(0, 0, W, H);

    // Grid lines
    const nGrid = 5;
    ctx.strokeStyle = 'rgba(128,128,128,.15)';
    ctx.lineWidth = 1;
    for (let i = 0; i <= nGrid; i++) {
      const v = minV + (rangeV / nGrid) * i;
      const y = yOf(v);
      ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - padR, y); ctx.stroke();
      ctx.fillStyle = 'rgba(128,128,128,.7)';
      ctx.font = '10px sans-serif'; ctx.textAlign = 'right';
      ctx.fillText(nf(v,1), padL - 4, y + 4);
    }
    // Zero line for symmetric charts (wind angle)
    if (def.symmetric && minV < 0 && maxV > 0) {
      const yZero = yOf(0);
      const yTop  = yOf(maxV);  // SB top (positive = starboard = above zero)
      const yBot  = yOf(minV);  // BB bottom (negative = port = below zero)

      // Theme-adaptive text color
      const textColor = getComputedStyle(document.body).getPropertyValue('--text').trim() || '#e0e0e0';
      const mutedColor = getComputedStyle(document.body).getPropertyValue('--muted').trim() || '#888';

      // ── SB/BB color bar on Y-axis (2px wide) ──
      // Green = SB (positive, above zero line)
      ctx.fillStyle = 'rgba(76,175,80,.7)';   // green
      ctx.fillRect(padL - 3, yTop, 2, yZero - yTop);
      // Red = BB (negative, below zero line)
      ctx.fillStyle = 'rgba(229,57,53,.7)';   // red
      ctx.fillRect(padL - 3, yZero, 2, yBot - yZero);

      // ── Zero line — theme-adaptive ──
      ctx.strokeStyle = mutedColor;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([]);
      ctx.beginPath(); ctx.moveTo(padL, yZero); ctx.lineTo(W - padR, yZero); ctx.stroke();

      // 0° label
      ctx.fillStyle = textColor;
      ctx.font = 'bold 11px sans-serif'; ctx.textAlign = 'right';
      ctx.fillText('0°', padL - 6, yZero + 4);

      // SB / BB labels next to bar
      ctx.font = '10px sans-serif'; ctx.textAlign = 'right';
      ctx.fillStyle = 'rgba(76,175,80,.8)';
      ctx.fillText('SB', padL - 6, yTop + 14);
      ctx.fillStyle = 'rgba(229,57,53,.8)';
      ctx.fillText('BB', padL - 6, yBot - 4);
    }
    // Time axis
    const nTime = Math.min(6, Math.floor(pw / 60));
    for (let i = 0; i <= nTime; i++) {
      const ts = new Date(tMin + (tRange / nTime) * i);
      const x = padL + (i / nTime) * pw;
      const label = ts.getHours().toString().padStart(2,'0') + ':' + ts.getMinutes().toString().padStart(2,'0');
      ctx.fillStyle = 'rgba(128,128,128,.7)';
      ctx.textAlign = 'center'; ctx.font = '10px sans-serif';
      ctx.fillText(label, x, H - padB + 16);
    }

    // Draw series
    function drawSeries(series, color, dashed) {
      if (!series || !series.length) return;
      ctx.beginPath();
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      if (dashed) ctx.setLineDash([6, 3]); else ctx.setLineDash([]);
      series.forEach((p, i) => {
        const x = xOf(p.t), y = yOf(p.v);
        i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
      });
      ctx.stroke();
      ctx.setLineDash([]);
    }
    drawSeries(data.s1, def.c1, false);
    drawSeries(data.s2, def.c2, true);

    // Scrub line + tooltip
    if (scrubX !== null && scrubX !== undefined) {
      // Find nearest data points
      const xRatio = (scrubX - padL) / pw;
      if (xRatio >= 0 && xRatio <= 1) {
        // Vertical scrub line
        ctx.strokeStyle = 'rgba(255,255,255,.4)';
        ctx.lineWidth = 1;
        ctx.setLineDash([4,3]);
        ctx.beginPath(); ctx.moveTo(scrubX, padT); ctx.lineTo(scrubX, padT + ph); ctx.stroke();
        ctx.setLineDash([]);

        // Find nearest points in each series
        function nearest(series) {
          if (!series || !series.length) return null;
          let best = null, bestDx = Infinity;
          for (const p of series) {
            const dx = Math.abs(xOf(p.t) - scrubX);
            if (dx < bestDx) { bestDx = dx; best = p; }
          }
          return best;
        }
        const p1 = nearest(data.s1);
        const p2 = nearest(data.s2);

        // Draw dots at nearest points
        if (p1) {
          ctx.beginPath(); ctx.arc(xOf(p1.t), yOf(p1.v), 5, 0, Math.PI*2);
          ctx.fillStyle = def.c1; ctx.fill();
        }
        if (p2) {
          ctx.beginPath(); ctx.arc(xOf(p2.t), yOf(p2.v), 5, 0, Math.PI*2);
          ctx.fillStyle = def.c2; ctx.fill();
        }

        // Update tooltip
        const tooltip = overlay.querySelector('#chart-tooltip');
        const time = p1 ? new Date(p1.t) : null;
        const timeStr = time ? time.getHours().toString().padStart(2,'0') + ':' + time.getMinutes().toString().padStart(2,'0') : '';
        tooltip.innerHTML = `
          <div class="tooltip-time">${timeStr}</div>
          ${p1 ? `<div class="tooltip-val" style="color:${def.c1}">${def.l1}: <b>${p1.v} ${data.unit}</b></div>` : ''}
          ${p2 ? `<div class="tooltip-val" style="color:${def.c2}">${def.l2}: <b>${p2.v} ${data.unit}</b></div>` : ''}
        `;
        tooltip.classList.remove('hidden');
        // Position tooltip: left or right of scrub line
        const tipW = 140;
        const tipLeft = scrubX + tipW + 20 > W ? scrubX - tipW - 10 : scrubX + 10;
        tooltip.style.left = tipLeft + 'px';
        tooltip.style.top = padT + 'px';
      }
    } else {
      overlay.querySelector('#chart-tooltip').classList.add('hidden');
    }
  }

  // ── Touch/mouse scrubbing ────────────────────────────────────────
  function handlePointer(e) {
    if (!currentData) return;
    const canvas = overlay.querySelector('#chart-canvas-full');
    const rect = canvas.getBoundingClientRect();
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const x = clientX - rect.left;
    const def = CHART_TYPES.find(c => c.id === activeType) || CHART_TYPES[0];
    if (animFrame) cancelAnimationFrame(animFrame);
    animFrame = requestAnimationFrame(() => draw(currentData, def, x));
    e.preventDefault();
  }
  function handlePointerEnd() {
    if (!currentData) return;
    const def = CHART_TYPES.find(c => c.id === activeType) || CHART_TYPES[0];
    if (animFrame) cancelAnimationFrame(animFrame);
    animFrame = requestAnimationFrame(() => draw(currentData, def, null));
  }

  const canvas = overlay.querySelector('#chart-canvas-full');
  canvas.addEventListener('mousemove', handlePointer);
  canvas.addEventListener('mouseleave', handlePointerEnd);
  canvas.addEventListener('touchmove', handlePointer, { passive: false });
  canvas.addEventListener('touchend', handlePointerEnd);

  // Redraw on resize
  window.addEventListener('resize', () => {
    if (currentData) {
      const def = CHART_TYPES.find(c => c.id === activeType) || CHART_TYPES[0];
      draw(currentData, def, null);
    }
  }, { once: true });

  // Initial load
  loadAndDraw(activeType);
}

/** Update the polar download link based on Strict checkbox state. */
function updatePolarUrl(fn){
  const el=document.getElementById('exp-polar');
  const strict=document.getElementById('exp-strict');
  if(!el) return;
  const base='/api/logs/'+encodeURIComponent(fn)+'/clean';
  el.href=strict&&strict.checked?base+'?strict=1':base;
}

/** Save polar-cleaned log to polar_logs folder on the server. */
async function savePolarToServer(fn){
  const strict=document.getElementById('exp-strict');
  const params='save=1'+(strict&&strict.checked?'&strict=1':'');
  const url=API_BASE+'/api/logs/'+encodeURIComponent(fn)+'/clean?'+params;
  toast('Saving…','info',10000);
  try{
    const r=await fetch(url);
    const d=await r.json();
    if(d.ok){
      toast(`💾 ${d.file} — ${d.sizeKB}KB`,'ok',4000);
    } else {
      toast('Error: '+(d.error||'unknown'),'err',6000);
    }
  }catch(e){toast('Error: '+e.message,'err',6000);}
}

function beforePrintMap(){
  if(!leafletMap||!_mapFitBounds) return;
  if(!_printPrevView) _printPrevView={center:leafletMap.getCenter(),zoom:leafletMap.getZoom()};
  leafletMap.invalidateSize({animate:false});
  leafletMap.fitBounds(_mapFitBounds,{animate:false});
}
function afterPrintMap(){
  const mapEl=document.getElementById('map');
  if(mapEl){mapEl.style.width='';mapEl.style.height='';}
  if(leafletMap&&_printPrevView){
    leafletMap.invalidateSize({animate:false});
    leafletMap.setView(_printPrevView.center,_printPrevView.zoom,{animate:false});
  }
  _printPrevView=null;
}
// Covers Ctrl/Cmd+P and the browser menu as well as the print button below.
window.addEventListener('beforeprint',beforePrintMap);
window.addEventListener('afterprint',afterPrintMap);
if(window.matchMedia){
  const mq=window.matchMedia('print');
  const onMq=e=>{ if(e.matches) beforePrintMap(); else afterPrintMap(); };
  if(mq.addEventListener) mq.addEventListener('change',onMq); else if(mq.addListener) mq.addListener(onMq);
}

function printReport(){
  // Set print header from current view
  const title=document.querySelector('.topbar-title');
  document.getElementById('print-title').textContent=document.getElementById('app-title').textContent+' — '+(title?title.textContent:'Voyage');
  document.getElementById('print-sub').textContent='Printed '+new Date().toLocaleDateString()+' '+new Date().toLocaleTimeString();
  if(!leafletMap||!_mapFitBounds){ window.print(); return; }
  // Give the map its printed size NOW, fit the whole route, and let the tiles
  // for that exact view load before the print dialog snapshots the page.
  const mapEl=document.getElementById('map');
  mapEl.style.width=PRINT_MAP_W+'px';
  mapEl.style.height='300px';
  beforePrintMap();
  const layers=[];
  leafletMap.eachLayer(l=>{ if(l instanceof L.TileLayer) layers.push(l); });
  const loaded=Promise.all(layers.map(l=>new Promise(res=>l.once('load',res))));
  const wait=ms=>new Promise(res=>setTimeout(res,ms));
  // 'load' never fires if every tile is already cached, so cap the wait.
  Promise.race([loaded,wait(1500)]).then(()=>wait(300)).then(()=>window.print());
}

async function delFile(fn){
  if(!confirm(t('confirmDelete',fn)))return;
  try{
    const r=await fetch(API_BASE+'/api/logs/'+fn,{method:'DELETE'});
    if(!r.ok){
      try{
        const err=JSON.parse(await r.text());
        if(err.voyages){toast(t('deleteInVoyage',err.voyages.join(', ')),'err',8000);}
        else{toast(err.error||('Error '+r.status),'err',6000);}
      }catch(e2){toast('Error '+r.status,'err');}
      return;
    }
    toast(t('delete')+' ✓','ok',2000);
    Object.keys(viewCache).forEach(k=>delete viewCache[k]);
    showList();
  }catch(e){toast(t('errorPrefix')+': '+e.message,'err');}
}

async function loadTrash(){
  try{return await api('/api/trash');}catch(e){return[];}
}
async function restoreTrash(fn){
  try{
    await postApi('/api/trash',{action:'restore',name:fn});
    toast(t('trashRestored')+' ✓','ok',2000);
    showSettings();
  }catch(e){toast('Error: '+e.message,'err');}
}
async function deleteTrash(fn){
  if(!confirm(t('trashDeleteConfirm',fn)))return;
  try{
    await postApi('/api/trash',{action:'delete',name:fn});
    toast(t('trashDelete')+' ✓','ok',2000);
    showSettings();
  }catch(e){toast('Error: '+e.message,'err');}
}
async function emptyTrash(){
  if(!confirm(t('trashEmptyConfirm')))return;
  try{
    await postApi('/api/trash',{action:'empty'});
    toast(t('trashEmptied')+' ✓','ok',2000);
    showSettings();
  }catch(e){toast('Error: '+e.message,'err');}
}

/* ════════════════════════════════════════════════════
   MANUAL EVENTS
   ════════════════════════════════════════════════════ */
function toast(msg,type,dur){
  document.querySelectorAll('.toast').forEach(el=>el.remove());
  const d=document.createElement('div');
  d.className='toast toast-'+(type||'info');
  d.textContent=msg;
  document.body.appendChild(d);
  setTimeout(()=>d.remove(),dur||4000);
}

function showAddEvent(fn){
  const form=document.getElementById('ev-form');
  form.classList.remove('hidden');
  const now=new Date();
  document.getElementById('ev-time').value=String(now.getHours()).padStart(2,'0')+':'+String(now.getMinutes()).padStart(2,'0');
  { const nd=document.getElementById('ev-nextday'); if(nd) nd.checked=false; }
  document.getElementById('ev-type').value='note';
  document.getElementById('ev-detail').value='';
  document.getElementById('ev-note-input').value='';
  const hrsEl=document.getElementById('ev-engine-hours');
  if(hrsEl){ hrsEl.value=''; hrsEl.dataset.auto=''; }
  _engStateManual=false; _engCtx=null;
  onEventTypeChange();
  // Reset save button to add mode
  const btn=document.getElementById('ev-save-btn');
  btn.setAttribute('onclick',`saveEvent('${fn}')`);
  btn.textContent='▶ '+t('evSave');
  document.getElementById('ev-detail').focus();
}

/** Read selected engine state from radio group. */
function getEngineStateValue(){
  const checked=document.querySelector('input[name="ev-engine-state-radio"]:checked');
  return checked?checked.value:'on';
}
function setEngineStateValue(v){
  const el=document.querySelector(`input[name="ev-engine-state-radio"][value="${v}"]`);
  if(el) el.checked=true;
}

/** Engine events already logged for this log, plus the current total —
 *  loaded when the form switches to 'engine', so that suggestEngineHours()
 *  can re-run instantly every time the entered time changes. */
let _engCtx=null, _engStateManual=false;
async function loadEngineFormContext(){
  const fn=window._currentLogFn;
  const [ef,eng]=await Promise.all([
    fn?api('/api/logs/'+encodeURIComponent(fn)+'/events').catch(()=>({manualEvents:[]})):{manualEvents:[]},
    api('/api/engine').catch(()=>null)
  ]);
  // All days, not just this log: an engine started at 23:30 is still running when the next log is opened.
  const own=(ef.manualEvents||[]).filter(e=>e.type==='engine'&&e.engineState&&e.time);
  const all=(eng&&Array.isArray(eng.engineEvents))?eng.engineEvents.slice():[];
  for(const e of own) if(!all.some(a=>a.time===e.time)) all.push(e);
  const events=all.sort((a,b)=>a.time.localeCompare(b.time));
  _engCtx={events,totalHours:(eng&&eng.totalHours!==undefined)?eng.totalHours:null};
}

/** Year, month, day the form's time belongs to: the log's own date, or the day after ("+1 day" ticked). */
function evFormYMD(){
  const [y,m,d]=currentLogDate.split('-').map(Number);
  const cb=document.getElementById('ev-nextday');
  if(cb&&cb.checked){ const n=new Date(y,m-1,d+1); return [n.getFullYear(),n.getMonth()+1,n.getDate()]; }
  return [y,m,d];
}
/** Epoch ms of the time entered in the event form, on the log's own date. */
function evFormTimeMs(){
  const tp=(document.getElementById('ev-time').value||'').match(/(\d{1,2}):(\d{2})/);
  if(!tp||typeof currentLogDate==='undefined'||!currentLogDate) return null;
  const [yr,mo,da]=evFormYMD();
  return new Date(yr,mo-1,da,+tp[1],+tp[2],0,0).getTime();
}

/**
 * Suggest engine state and hour-meter reading FOR THE TIME ENTERED in the
 * form — not for the moment the form happens to be filled in. Logging a
 * stop at 14:00 from the sofa at 19:00 must give start + 1h, not start + 6h,
 * so this re-runs whenever the time (or the on/off choice) changes. It never
 * overwrites a reading the user typed themselves (dataset.auto marks values
 * that were filled in by this function).
 */
let _sugSeq=0;
/** Hour meter (estimated or verified) at a moment, from the engine timeline on the server. */
async function serverMeterAt(ms){
  try{
    const r=await api('/api/engine/meter?at='+encodeURIComponent(new Date(ms).toISOString()));
    return (r&&r.known)?r.hours:null;
  }catch(e){ return null; }
}
async function suggestEngineHours(){
  if(document.getElementById('ev-type').value!=='engine'||!_engCtx) return;
  const tMs=evFormTimeMs();
  if(tMs===null) return;
  const hrsEl=document.getElementById('ev-engine-hours');
  const before=_engCtx.events.filter(e=>new Date(e.time).getTime()<tMs);
  const prev=before.length?before[before.length-1]:null;
  if(!_engStateManual) setEngineStateValue(prev&&prev.engineState==='on'?'off':'on');

  if(hrsEl.value!==''&&hrsEl.dataset.auto!=='1') return; // user's own value
  const seq=++_sugSeq;
  // A reading someone typed in counts; a suggestion that was merely saved does not.
  const typed=e=>e.engineHours!==undefined&&!e.engineHoursEst;
  const readingBefore=(arr)=>{ for(let i=arr.length-1;i>=0;i--) if(arr[i].engineHours!==undefined) return arr[i].engineHours; return null; };
  let sug=null;
  if(getEngineStateValue()==='off'){
    // Meter at the last start + hours elapsed between that start and the entered time.
    // The start's own typed reading wins; otherwise the timeline's estimate for that moment
    // (which includes engine runs the RPM sensor detected), otherwise the last known reading.
    const idxOn=(()=>{ for(let i=before.length-1;i>=0;i--) if(before[i].engineState==='on') return i; return -1; })();
    if(idxOn>=0){
      const on=before[idxOn];
      let startReading=typed(on)?on.engineHours:null;
      if(startReading===null) startReading=await serverMeterAt(new Date(on.time).getTime());
      if(startReading===null) startReading=(on.engineHours!==undefined)?on.engineHours:readingBefore(before.slice(0,idxOn));
      if(startReading!==null){
        sug=startReading+Math.max(0,(tMs-new Date(on.time).getTime())/3600000);
      }
    }
  } else {
    // A start: the meter as it stands at the entered time, else the latest reading, else the current total.
    sug=await serverMeterAt(tMs);
    if(sug===null){ const r=readingBefore(before); sug=(r!==null)?r:_engCtx.totalHours; }
  }
  if(seq!==_sugSeq) return;                                  // a newer suggestion is on its way
  if(hrsEl.value!==''&&hrsEl.dataset.auto!=='1') return;     // the user typed while we were asking
  if(sug===null||sug===undefined){
    if(hrsEl.dataset.auto==='1'){ hrsEl.value=''; hrsEl.dataset.auto=''; }
    return;
  }
  hrsEl.value=(+sug).toFixed(1);
  hrsEl.dataset.auto='1';
  hrsEl.title=t('hourMeterSuggested')||'Suggested from session duration — adjust if you know the exact reading';
}

/** Show/hide engine-specific fields based on selected event type. */
function onEventTypeChange(){
  const type=document.getElementById('ev-type').value;
  const row=document.getElementById('ev-engine-row');
  if(!row) return;
  if(type==='engine'){
    row.classList.remove('hidden');
    loadEngineFormContext().then(suggestEngineHours).catch(()=>{});
  } else {
    row.classList.add('hidden');
  }
}

function showEditEvent(fn,type,time,detail,note){
  const form=document.getElementById('ev-form');
  form.classList.remove('hidden');
  document.getElementById('ev-type').value=type;
  document.getElementById('ev-detail').value=detail||'';
  // Convert stored UTC time to local-time for the time input
  if(time){
    const d=new Date(time);
    if(!isNaN(d.getTime())){
      const hh=String(d.getHours()).padStart(2,'0');
      const mm=String(d.getMinutes()).padStart(2,'0');
      document.getElementById('ev-time').value=hh+':'+mm;
      // An event that falls on the day after this log's date is edited with "+1 day" ticked.
      try{
        const [cy,cm,cd]=currentLogDate.split('-').map(Number);
        const nd=document.getElementById('ev-nextday');
        if(nd) nd.checked=new Date(d.getFullYear(),d.getMonth(),d.getDate())>new Date(cy,cm-1,cd);
      }catch(e){}
    } else {
      document.getElementById('ev-time').value='';
    }
  } else {
    document.getElementById('ev-time').value='';
  }
  document.getElementById('ev-note-input').value=note||'';
  // Pre-fill engine fields if this is an engine event (load from manualEvents)
  _engStateManual=true; // editing: the stored on/off state is not a suggestion
  if(type==='engine'){
    api('/api/logs/'+encodeURIComponent(fn)+'/events').then(ef=>{
      const ev=(ef.manualEvents||[]).find(e=>e.type==='engine'&&e.time===time);
      if(ev){
        if(ev.engineState) setEngineStateValue(ev.engineState);
        const hoursEl=document.getElementById('ev-engine-hours');
        if(hoursEl){
          const mt=(window._evMeters||{})[time];
          if(ev.engineHours!==undefined){ hoursEl.value=ev.engineHours; hoursEl.dataset.auto=ev.engineHoursEst?'1':''; }
          else if(mt){ hoursEl.value=(+mt.h).toFixed(1); hoursEl.dataset.auto='1'; }   // the proposal
          else { hoursEl.value=''; hoursEl.dataset.auto=''; }
        }
      }
    }).catch(()=>{});
  }
  onEventTypeChange();
  // Switch save button to update mode
  const btn=document.getElementById('ev-save-btn');
  btn.setAttribute('onclick',`updateEvent('${fn}','${type}','${time}')`);
  btn.textContent='✓ '+t('evSave');
  document.getElementById('ev-detail').focus();
}

async function updateEvent(fn,oldType,oldTime){
  const type=document.getElementById('ev-type').value;
  const detail=document.getElementById('ev-detail').value.trim();
  const timeInput=document.getElementById('ev-time').value;
  const note=document.getElementById('ev-note-input').value.trim();
  if(!detail&&type!=='engine'){toast(t('evDetail'),'err');document.getElementById('ev-detail').focus();return;}
  const tp=(timeInput||'').match(/(\d{1,2}):(\d{2})/);
  const hh=tp?parseInt(tp[1]):12;
  const mm=tp?parseInt(tp[2]):0;
  // Local-time to UTC conversion (same as saveEvent)
  const [yr,mo,da]=evFormYMD();
  const d=new Date(yr,mo-1,da,hh,mm,0,0);
  const newTime=d.toISOString();
  toast('Saving…','info',10000);
  try{
    const url=API_BASE+'/api/logs/'+encodeURIComponent(fn)+'/events';
    await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'delete',type:oldType,time:oldTime})});
    const engState=getEngineStateValue();
    // Engine events keep no default text: engineState says what happened, evText() translates it.
    // Saving an older event that still holds the stored default text clears it.
    const payload={action:'add',type,detail:(type==='engine'&&LEGACY_ENGINE_TEXTS.includes(detail))?'':detail,time:newTime,note:note||undefined};
    if(type==='engine'){
      payload.engineState=engState;
      const hoursEl=document.getElementById('ev-engine-hours');
      if(hoursEl&&hoursEl.value!==''){
        const h=parseFloat(hoursEl.value);
        if(!isNaN(h)&&h>=0){ payload.engineHours=h; if(hoursEl.dataset.auto==='1') payload.engineHoursEst=true; }
      }
    }
    await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
    toast('Updated ✓','ok',2000);
    hideAddEvent();
    viewFile(fn);
  }catch(e){toast('Error: '+e.message,'err',8000);}
}
function hideAddEvent(){document.getElementById('ev-form').classList.add('hidden');}

async function saveEvent(fn){
  toast('Saving…','info',10000);
  try{
    const type=document.getElementById('ev-type').value;
    const timeStr=document.getElementById('ev-time').value;
    const detail=document.getElementById('ev-detail').value.trim();
    const note=document.getElementById('ev-note-input').value.trim();
    if(!detail&&type!=='engine'){toast(t('evDetail'),'err');document.getElementById('ev-detail').focus();return;}
    const tp=(timeStr||'').match(/(\d{1,2}):(\d{2})/);
    const hh=tp?parseInt(tp[1]):12;
    const mm=tp?parseInt(tp[2]):0;
    // Interpret user-entered time as LOCAL time (matches the time picker behavior).
    // Build a Date using local-tz components, then convert to UTC ISO for storage.
    const [yr,mo,da]=evFormYMD();
    const d=new Date(yr,mo-1,da,hh,mm,0,0);
    if(isNaN(d.getTime())){toast('Invalid date','err',8000);return;}
    const evTime=d.toISOString();
    const payload={action:'add',type,detail,time:evTime,note:note||undefined};
    // Engine event: include state and optional hour-meter reading.
    // Hard validation: refuse two consecutive "on" or "off" events —
    // this is exactly the data bug that silently dropped engine sessions
    // from the hours total (see nmea0183_2026-08-25 events).
    if(type==='engine'){
      const engState=getEngineStateValue();
      // Across all days: the guard must see an "on" logged on the day before as well.
      const engEvents=await api('/api/engine')
        .then(e=>e.engineEvents||[])
        .catch(()=>[]);
      engEvents.sort((a,b)=>(a.time||'').localeCompare(b.time||''));
      // Find the state that would be active immediately before evTime
      let priorState=null;
      for(const ev of engEvents){ if(ev.time<evTime) priorState=ev.engineState; }
      if(priorState===engState){
        const label=engState==='on'?(t('engineStarted')||'Engine started'):(t('engineStopped')||'Engine stopped');
        toast((t('engineDupState')||'Cannot log "{0}" twice in a row — engine is already {1}').replace('{0}',label).replace('{1}',engState),'err',6000);
        return;
      }
      payload.engineState=engState;
      const hoursEl=document.getElementById('ev-engine-hours');
      if(hoursEl&&hoursEl.value!==''){
        const h=parseFloat(hoursEl.value);
        if(!isNaN(h)&&h>=0){ payload.engineHours=h; if(hoursEl.dataset.auto==='1') payload.engineHoursEst=true; }
      }
      // No default text is stored when the field is left blank: engineState says what
      // happened and every device translates it itself (see evText).
    }
    const url=API_BASE+'/api/logs/'+encodeURIComponent(fn)+'/events';
    const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
    const body=await r.text();
    if(!r.ok){toast('Error '+r.status+': '+body.substring(0,100),'err',8000);return;}
    toast('Event saved ✓','ok',2000);
    hideAddEvent();
    viewFile(fn);
  }catch(e){console.error('saveEvent',e);toast('Error: '+e.message,'err',8000);}
}

function editNote(fn,type,time,btn,voyageId,detail){
  const item=btn.closest('.ev-item');
  let next=item.nextElementSibling;
  if(next&&next.classList.contains('ev-note-editor')){next.remove();return;}
  let old='';
  if(next&&next.classList.contains('ev-note')){
    const txt=next.querySelector('.ev-note-text');
    old=txt?txt.textContent:next.textContent;
    next.remove();
  }
  const ed=document.createElement('div');
  ed.className='ev-note-editor';
  const inp=document.createElement('input');
  inp.type='text';
  inp.className='ev-note-input';
  inp.value=old;
  inp.placeholder=t('evNote');
  inp.onkeydown=e=>{if(e.key==='Enter')saveNote(fn,type,time,inp.value,voyageId,detail);};
  ed.appendChild(inp);
  const sb=document.createElement('span');
  sb.className='btn btn-sm btn-blue';
  sb.textContent='✓';
  sb.onclick=()=>saveNote(fn,type,time,inp.value,voyageId,detail);
  ed.appendChild(sb);
  item.after(ed);
  inp.focus();
}

/** Hour meter (and note) of an automatically detected engine event. A typed-in value becomes a
 *  verified reading: it replaces the estimate and the totals on the Engine and Maintenance tabs
 *  continue from it. Empty + "back to estimate" removes it again. */
function editEngineReading(fn,time,btn,voyageId,detail){
  const item=btn.closest('.ev-item');
  let next=item.nextElementSibling;
  if(next&&next.classList.contains('ev-note-editor')){next.remove();return;}
  let old='';
  if(next&&next.classList.contains('ev-note')){
    const txt=next.querySelector('.ev-note-text');
    old=txt?txt.textContent:next.textContent;
    next.remove();
  }
  const m=(window._evMeters||{})[time]||{h:null,v:false};
  const ed=document.createElement('div');
  ed.className='ev-note-editor ev-engine-editor';
  const lab=document.createElement('label');
  lab.className='eng-field-label ev-engine-label';
  lab.textContent='⏱ '+t('engineReadingLabel');
  const hrs=document.createElement('input');
  hrs.type='number'; hrs.step='0.1'; hrs.min='0';
  hrs.className='ev-note-input ev-meter-input';
  hrs.value=(m.h!==null&&m.h!==undefined)?(+m.h).toFixed(1):'';
  hrs.placeholder=t('engineReadingHint');
  hrs.oninput=()=>{hrs.dataset.touched='1';};
  const inp=document.createElement('input');
  inp.type='text'; inp.className='ev-note-input';
  inp.value=old; inp.placeholder=t('evNote');
  const go=reset=>saveEngineReading(fn,time,hrs,inp.value,old,voyageId,detail,reset);
  inp.onkeydown=e=>{if(e.key==='Enter')go(false);};
  hrs.onkeydown=e=>{if(e.key==='Enter')go(false);};
  const sb=document.createElement('span');
  sb.className='btn btn-sm btn-blue'; sb.textContent='✓'; sb.onclick=()=>go(false);
  ed.appendChild(lab); ed.appendChild(hrs); ed.appendChild(inp); ed.appendChild(sb);
  if(m.v){
    const rb=document.createElement('span');
    rb.className='btn btn-sm'; rb.textContent='↺ '+t('engineReadingReset'); rb.onclick=()=>go(true);
    ed.appendChild(rb);
  }
  item.after(ed);
  hrs.focus();
}

async function saveEngineReading(fn,time,hrsEl,note,oldNote,voyageId,detail,reset){
  toast('Saving…','info',10000);
  try{
    const url=API_BASE+'/api/logs/'+encodeURIComponent(fn)+'/events';
    const post=b=>fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(b)});
    let hours;
    if(reset) hours='';
    else if(hrsEl.dataset.touched==='1') hours=hrsEl.value;
    if(hours!==undefined){
      const r=await post({action:'engineReading',time,hours});
      if(!r.ok){toast('Error '+r.status,'err');return;}
    }
    if(note!==oldNote) await post({action:'note',type:'engine',time,detail:detail||'',note});
    toast('✓','ok',2000);
    if(voyageId) viewVoyage(voyageId); else viewFile(fn);
  }catch(e){toast('Error: '+e.message,'err',8000);}
}

async function saveNote(fn,type,time,note,voyageId,detail){
  toast('Saving…','info',10000);
  try{
    const url=API_BASE+'/api/logs/'+encodeURIComponent(fn)+'/events';
    const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'note',type,time,detail:detail||'',note})});
    const body=await r.text();
    if(!r.ok){toast('Error '+r.status,'err');return;}
    toast('Note saved ✓','ok',2000);
    if(voyageId) viewVoyage(voyageId); else viewFile(fn);
  }catch(e){toast('Error: '+e.message,'err',8000);}
}

function markLogNoteDirty(){
  const btn=document.getElementById('log-note-save');
  if(btn&&!btn.classList.contains('dirty')) btn.classList.add('dirty');
}
function markVoyageNoteDirty(){
  const btn=document.getElementById('voyage-note-save');
  if(btn&&!btn.classList.contains('dirty')) btn.classList.add('dirty');
}

async function saveLogNote(fn){
  const text=document.getElementById('log-note').value.trim();
  try{
    const url=API_BASE+'/api/logs/'+encodeURIComponent(fn)+'/events';
    await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'lognote',text})});
    const btn=document.getElementById('log-note-save');
    if(btn) btn.classList.remove('dirty');
    toast(t('logNote')+' ✓','ok',2000);
  }catch(e){toast('Error: '+e.message,'err');}
}

async function saveVoyageNote(vid){
  const text=document.getElementById('voyage-note').value.trim();
  try{
    await postApi('/api/voyages',{action:'update',id:vid,note:text});
    const btn=document.getElementById('voyage-note-save');
    if(btn) btn.classList.remove('dirty');
    toast(t('voyageNote')+' ✓','ok',2000);
  }catch(e){toast('Error: '+e.message,'err');}
}

async function delEvent(fn,type,time,voyageId){
  if(!confirm(t('evDelete')+'?')) return;
  try{
    const url=API_BASE+'/api/logs/'+encodeURIComponent(fn)+'/events';
    const r=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'delete',type,time})});
    if(!r.ok){toast('Delete error','err');return;}
    toast('Deleted','ok',2000);
    if(voyageId) viewVoyage(voyageId); else viewFile(fn);
  }catch(e){toast('Error: '+e.message,'err',8000);}
}

function filterVoyageEvents(day,btn){
  document.querySelectorAll('.ev-day-btn').forEach(b=>b.classList.remove('active'));
  btn.classList.add('active');
  const items=document.querySelectorAll('#v-ev-list > [data-day]');
  for(const el of items){
    el.style.display=(!day||el.dataset.day===day)?'':'none';
  }
}

/* ── Settings page ── */
function showSettings(){
  stopAuto();destroyMap();
  currentView={type:'settings'};
  if(!_fromPop) history.pushState({type:'list',tab:'settings'},'','#settings');
  const el=document.getElementById('app');
  el.innerHTML=`<div class="loading">${t('loading')}</div>`;
  _renderSettings(el);
}

async function _renderSettings(el){

  const COMMON_TZ=['Europe/Amsterdam','Europe/London','Europe/Berlin','Europe/Paris','Europe/Athens',
    'America/New_York','America/Chicago','America/Los_Angeles','America/Anchorage',
    'Asia/Tokyo','Australia/Sydney','Pacific/Auckland','Atlantic/Azores','Atlantic/Canary'];

  let h=renderTabs();

  // ── Time & language ──
  h+=`<div class="card"><div class="set-group">
    <div class="set-group-title">${t('setTimeLang')}</div>
    <div class="set-row">
      <div class="set-label">${t('setLang')}</div>
      <select class="set-select" onchange="chooseLang(this.value)">
        ${(LANGS.length?LANGS:[{code:'en',name:'English'},{code:'nl',name:'Nederlands'}]).map(l=>`<option value="${esc(l.code)}" ${P.lang===l.code?'selected':''}>${esc(l.name)}</option>`).join('')}
      </select>
    </div>
    <div class="set-hint" style="font-size:.75em;color:var(--muted);padding:0 0 8px">${t('setLangHint')}</div>
    <div class="set-row">
      <div class="set-label">${t('setTZ')}</div>
      <select class="set-select" onchange="setSave('tz',this.value);toggleCustomTZ()">
        <option value="local" ${P.tz==='local'?'selected':''}>${t('tzDevice')}</option>
        <option value="utc" ${P.tz==='utc'?'selected':''}>UTC / Zulu</option>
        <option value="custom" ${P.tz==='custom'?'selected':''}>${t('tzCustom')}</option>
      </select>
    </div>
    <div class="set-row" id="set-tz-custom" class="tz-custom ${P.tz==='custom'?'show':''}">
      <div class="set-label">${t('setTZPick')}</div>
      <select class="set-select" onchange="setSave('tzCustom',this.value)">
        <option value="">—</option>
        ${COMMON_TZ.map(z=>`<option value="${z}" ${P.tzCustom===z?'selected':''}>${z.replace(/_/g,' ')}</option>`).join('')}
      </select>
    </div>
  </div></div>`;

  // ── Units ──
  h+=`<div class="card"><div class="set-group">
    <div class="set-group-title">${t('setUnits')}</div>
    <div class="set-row">
      <div class="set-label">${t('setSpeed')}</div>
      <select class="set-select" onchange="setSave('speedUnit',this.value)">
        <option value="kn" ${P.speedUnit==='kn'?'selected':''}>Knots</option>
        <option value="kmh" ${P.speedUnit==='kmh'?'selected':''}>km/h</option>
        <option value="ms" ${P.speedUnit==='ms'?'selected':''}>m/s</option>
      </select>
    </div>
    <div class="set-row">
      <div class="set-label">${t('setDist')}</div>
      <select class="set-select" onchange="setSave('distUnit',this.value)">
        <option value="nm" ${P.distUnit==='nm'?'selected':''}>Nautical miles</option>
        <option value="km" ${P.distUnit==='km'?'selected':''}>Kilometers</option>
      </select>
    </div>
    <div class="set-row">
      <div class="set-label">${t('setDepth')}</div>
      <select class="set-select" onchange="setSave('depthUnit',this.value)">
        <option value="m" ${P.depthUnit==='m'?'selected':''}>Meters</option>
        <option value="ft" ${P.depthUnit==='ft'?'selected':''}>Feet</option>
        <option value="fathom" ${P.depthUnit==='fathom'?'selected':''}>Fathoms</option>
      </select>
    </div>
    <div class="set-row">
      <div class="set-label">${t('setTemp')}</div>
      <select class="set-select" onchange="setSave('tempUnit',this.value)">
        <option value="C" ${P.tempUnit==='C'?'selected':''}>°C</option>
        <option value="F" ${P.tempUnit==='F'?'selected':''}>°F</option>
      </select>
    </div>
    <div class="set-row">
      <div class="set-label">${t('setWind')}</div>
      <select class="set-select" onchange="setSave('windUnit',this.value)">
        <option value="kn" ${P.windUnit==='kn'?'selected':''}>Knots</option>
        <option value="ms" ${P.windUnit==='ms'?'selected':''}>m/s</option>
        <option value="bft" ${P.windUnit==='bft'?'selected':''}>Beaufort</option>
      </select>
    </div>
    <div class="set-row">
      <div class="set-label">${t('setPress')}</div>
      <select class="set-select" onchange="setSave('pressUnit',this.value)">
        <option value="hPa" ${P.pressUnit==='hPa'?'selected':''}>hPa / mbar</option>
        <option value="inHg" ${P.pressUnit==='inHg'?'selected':''}>inHg</option>
      </select>
    </div>
  </div></div>`;

  // ── Map ──
  h+=`<div class="card"><div class="set-group">
    <div class="set-group-title">${t('setMap')}</div>
    <div class="set-row">
      <div class="set-label">${t('setSeaMap')}<small>${t('setSeaMapHint')}</small></div>
      <input type="checkbox" class="set-check" ${P.seaMap?'checked':''} onchange="setSave('seaMap',this.checked)">
    </div>
    <div class="set-row">
      <div class="set-label">${t('setMapHeight')}</div>
      <select class="set-select" onchange="setSave('mapHeight',this.value)">
        <option value="30vh" ${P.mapHeight==='30vh'?'selected':''}>${t('setCompact')} (30%)</option>
        <option value="45vh" ${P.mapHeight==='45vh'?'selected':''}>${t('setDefault')} (45%)</option>
        <option value="60vh" ${P.mapHeight==='60vh'?'selected':''}>${t('setLarge')} (60%)</option>
      </select>
    </div>
  </div></div>`;

  // ── Display ──
  h+=`<div class="card"><div class="set-group">
    <div class="set-group-title">${t('setDisplay')}</div>
    <div class="set-row">
      <div class="set-label">${t('setLogLines')}</div>
      <select class="set-select" onchange="setSave('logLines',parseInt(this.value))">
        <option value="50" ${P.logLines===50?'selected':''}>50</option>
        <option value="100" ${P.logLines===100?'selected':''}>100</option>
        <option value="200" ${P.logLines===200?'selected':''}>200</option>
        <option value="500" ${P.logLines===500?'selected':''}>500</option>
        <option value="0" ${P.logLines===0?'selected':''}>${t('all')}</option>
      </select>
    </div>
    <div class="set-row">
      <div class="set-label">${t('setAutoRefresh')}</div>
      <select class="set-select" onchange="setSave('autoRefreshSec',parseInt(this.value))">
        <option value="3" ${P.autoRefreshSec===3?'selected':''}>3s</option>
        <option value="5" ${P.autoRefreshSec===5?'selected':''}>5s</option>
        <option value="10" ${P.autoRefreshSec===10?'selected':''}>10s</option>
        <option value="0" ${P.autoRefreshSec===0?'selected':''}>${t('off')}</option>
      </select>
    </div>
    <div class="set-row">
      <div class="set-label">${t('setCompactMode')}<small>${t('setCompactHint')}</small></div>
      <input type="checkbox" class="set-check" ${P.compact?'checked':''} onchange="setSave('compact',this.checked);applyCompact()">
    </div>
  </div></div>`;

  // ── Export ──
  h+=`<div class="card"><div class="set-group">
    <div class="set-group-title">${t('setExport')}</div>
    <div class="set-row">
      <div class="set-label">${t('setGpxAis')}</div>
      <input type="checkbox" class="set-check" ${P.gpxAis?'checked':''} onchange="setSave('gpxAis',this.checked)">
    </div>
    <div class="set-row">
      <div class="set-label">${t('setGpxEvents')}</div>
      <input type="checkbox" class="set-check" ${P.gpxEvents?'checked':''} onchange="setSave('gpxEvents',this.checked)">
    </div>
  </div></div>`;

  // ── Engine / Fuel config ──
  try{
    const eng=await api('/api/engine');
    h+=`<div class="card"><div class="set-group">
      <div class="set-group-title">${t('engineTab')}</div>
      <div class="set-row">
        <div class="set-label">${t('fuelTankCapacity')}</div>
        <input type="number" class="set-select" id="ec-cap" value="${eng.config.tankCapacityLiters||''}" style="width:80px" onchange="saveEngConfig()">
      </div>
      <div class="set-row">
        <div class="set-label">${t('engineBaseHours')}</div>
        <input type="number" class="set-select" id="ec-base" value="${eng.config.baseHours||''}" step="0.1" style="width:80px" onchange="saveEngConfig()">
      </div>
      <div class="set-row">
        <div class="set-label">${t('tankSensorPath')}<small>${eng.tankLevel!==null?'✓ '+Math.round(eng.tankLevel*100)+'%':'✕'}</small></div>
        <input type="text" class="set-select" id="ec-tank" value="${eng.config.tankSensorPath||'tanks.fuel.0.currentLevel'}" style="width:180px;font-size:.75em" onchange="saveEngConfig()">
      </div>
    </div></div>`;

    // Maintenance intervals
    h+=`<div class="card"><div class="set-group">
      <div class="set-group-title">${t('maintenanceSchedule')}</div>
      <div class="set-row" style="border-bottom:none;padding-bottom:0">
        <div class="set-label"></div>
        <div style="display:flex;gap:4px;align-items:center;font-size:.68em;color:var(--muted);text-transform:uppercase;font-weight:600">
          <span style="width:72px;text-align:center">${t('durH')}</span>
          <span style="width:20px;text-align:center">${t('or')||'of'}</span>
          <span style="width:72px;text-align:center">mnd</span>
        </div>
      </div>`;
    for(let i=0;i<(eng.schedule||[]).length;i++){
      const s=eng.schedule[i];
      const icon=MAINT_ICONS[s.type]||'🔧';
      h+=`<div class="set-row">
        <div class="set-label">${icon} ${maintLabel(s.type)}</div>
        <div style="display:flex;gap:4px;align-items:center">
          <input type="number" class="set-select maint-interval-input" id="ms-h-${i}" value="${s.intervalHours||''}" placeholder="—">
          <span class="tiny-text">${t('or')||'of'}</span>
          <input type="number" class="set-select maint-interval-input" id="ms-m-${i}" value="${s.intervalMonths||''}" placeholder="—">
        </div>
      </div>`;
    }
    h+=`<div class="set-row"><span class="btn btn-sm btn-blue" onclick="saveMaintIntervals(${(eng.schedule||[]).length})">${t('save')||'Save'}</span></div>`;
    h+=`</div></div>`;
  }catch(e){}

  // ── Storage ──
  try{
    const st=await api('/api/stats');
    if(st&&st.storage){
      const s=st.storage;
      h+=`<div class="card"><div class="set-group">
        <div class="set-group-title">${t('storageUsage')}</div>
        <div class="set-row"><div class="set-label">${t('storageLogs')}</div><div>${s.logCount}</div></div>
        <div class="set-row"><div class="set-label">${t('storageCompressed')}</div><div>${s.compressedCount}</div></div>
        <div class="set-row"><div class="set-label">${t('storageTrash')}</div><div>${s.trashCount}</div></div>
        <div class="set-row"><div class="set-label">${t('storageUsage')}</div><div>${s.totalMB} MB</div></div>
        <div class="set-row"><div class="set-label">${t('warmCache')}<small>${t('warmCacheHint')}</small></div><span class="btn btn-sm btn-blue" id="warm-btn" onclick="warmCache()">▶</span></div>
      </div></div>`;
    }
  }catch(e){}

  // ── Back-up ──
  h+=await backupCardHtml();

  // ── Trash ──
  const trashFiles=await loadTrash();
  h+=`<div class="card"><div class="set-group">
    <div class="set-group-title">${t('trash')}</div>`;
  if(trashFiles.length){
    for(const f of trashFiles){
      h+=`<div class="set-row">
        <div class="set-label">${f.date}<small>${fmtSize(f.size)}</small></div>
        <div style="display:flex;gap:6px">
          <span class="btn btn-sm btn-blue" onclick="restoreTrash('${f.name}')">${t('trashRestore')}</span>
          <span class="btn btn-sm btn-red" onclick="deleteTrash('${f.name}')">✕</span>
        </div>
      </div>`;
    }
    h+=`<div class="set-row"><span class="btn btn-sm btn-red" onclick="emptyTrash()">${t('trashEmptyAll')}</span></div>`;
  } else {
    h+=`<div class="set-row"><div class="set-label" class="meta-text">${t('trashEmpty')}</div></div>`;
  }
  h+=`</div></div>`;

  // ── Reset ──
  h+=`<div class="set-reset"><span class="btn btn-red" onclick="if(confirm(t('setResetConfirm'))){localStorage.removeItem('nmea-prefs');P=Object.assign({},PREF_DEFAULTS);savePrefs();applyTheme('dark');applyCompact();showSettings();}">${t('setReset')}</span></div>`;

  el.innerHTML=h;
}

/* ── Back-up and restore of the hand-typed data ──────────────────── */
async function backupCardHtml(){
  let b;
  try{ b=await api('/api/backup/status'); }catch(e){ return ''; }
  const list=b.list||[];
  const last=list.find(r=>r.kind==='backup');
  let h=`<div class="card"><div class="set-group">
    <div class="set-group-title">💾 ${t('backupTitle')}</div>
    <div class="set-hint" style="font-size:.75em;color:var(--muted);padding:0 0 8px">${t('backupHint')}</div>
    <div class="set-row"><div class="set-label">${t('backupLast')}<small>${last?esc(fmtTime(last.time)):t('backupNone')}${b.autoDays>0?' · '+esc(t('backupAuto',b.autoDays)):''}</small></div>
      <span class="btn btn-sm btn-blue" onclick="backupNow()" title="${esc(t('backupNow'))}">${t('backupNow')}</span></div>
    <div class="set-row"><div class="set-label">${t('backupDownload')}<small>${t('backupDownloadHint')}</small></div>
      <a class="btn btn-sm btn-blue" href="${API_BASE}/api/backup/download" download>⬇</a></div>
    <div class="set-row"><div class="set-label">${t('backupDownloadLogs')}<small>${esc(t('backupDownloadLogsHint',b.logsCount||0,nf((b.logsBytes||0)/1048576,0)))}</small></div>
      <a class="btn btn-sm btn-blue" href="${API_BASE}/api/backup/download?logs=1" download>⬇ ZIP</a></div>
    <div class="set-row"><div class="set-label">${t('backupRestoreFile')}<small>${t('backupRestoreFileHint')}</small></div>
      <label class="btn btn-sm btn-blue">📂<input type="file" accept=".json,application/json" style="display:none" onchange="restoreBackupFile(this)"></label></div>`;
  h+=b.usbDirectory
    ?`<div class="set-row"><div class="set-label">${t('backupUsb')}<small>${esc(b.usbDirectory)}</small></div><div>${b.usbAvailable?'✓':'⚠️ '+esc(t('backupUsbMissing'))}</div></div>`
    :`<div class="set-hint" style="font-size:.75em;color:var(--muted);padding:4px 0">${t('backupUsbHint')}</div>`;
  if(list.length){
    h+=`<div class="set-group-title" style="margin-top:10px">${t('backupSaved')}</div>`;
    for(const r of list.slice(0,8)){
      const usb=b.usbDirectory&&r.dir===b.usbDirectory;
      h+=`<div class="set-row"><div class="set-label">${esc(fmtTime(r.time))}<small>${r.kind==='pre-restore'?esc(t('backupPreRestore'))+' · ':''}${fmtSize(r.size)}${usb?' · USB':''}</small></div>
        <div style="display:flex;gap:6px">
          <a class="btn btn-sm btn-blue" href="${API_BASE}/api/backup/download?name=${encodeURIComponent(r.name)}" download>⬇</a>
          <span class="btn btn-sm btn-red" onclick="restoreBackupSaved('${esc(r.name)}')">${t('backupRestore')}</span>
        </div></div>`;
    }
  }
  return h+`</div></div>`;
}
async function backupNow(){
  toast(t('backupBusy'),'info',3000);
  try{
    const r=await postApi('/api/backup/save',{});
    const bad=(r.results||[]).filter(x=>!x.ok);
    if(r.ok&&!bad.length) toast(t('backupDone'),'ok',3000);
    else if(r.ok) toast(t('backupDonePartly',bad.map(x=>x.error).join('; ')),'warn',8000);
    else toast(t('backupFailed'),'err',8000);
  }catch(e){ toast(e.message,'err',8000); }
  showSettings();
}
async function restoreBackup(payload,files,created){
  if(!confirm(t('backupRestoreConfirm',files,created?fmtTime(created):'—'))) return;
  toast(t('backupBusy'),'info',10000);
  try{
    const r=await postApi('/api/backup/restore',payload);
    toast(t('backupRestored',r.restored),'ok',5000);
  }catch(e){ toast(e.message,'err',8000); }
  showSettings();
}
function restoreBackupFile(input){
  const f=input.files&&input.files[0]; if(!f) return;
  const rd=new FileReader();
  rd.onload=()=>{
    let b; try{ b=JSON.parse(rd.result); }catch(e){ toast(t('backupBadFile'),'err',6000); return; }
    if(!b||b.kind!=='sailing-log-backup'||!b.files){ toast(t('backupBadFile'),'err',6000); return; }
    restoreBackup({bundle:b},Object.keys(b.files).length,b.created);
  };
  rd.readAsText(f);
  input.value='';
}
async function restoreBackupSaved(name){
  let meta=null;
  try{ meta=(await api('/api/backup/status')).list.find(r=>r.name===name); }catch(e){}
  restoreBackup({name},'?',meta?meta.time:null);
}

function setSave(key,val){P[key]=val;savePrefs();}
function toggleCustomTZ(){
  const el=document.getElementById('set-tz-custom');
  if(el) el.style.display=P.tz==='custom'?'':'none';
}
function reloadLang(){loadLang(P.lang).then(()=>showSettings());}
/** Pick a language for this device. The server keeps the last choice as its default,
 *  used only for text that has no reader (SignalK notifications, exports without ?lang=). */
function chooseLang(code){
  P.lang=code; P.langSet=true; savePrefs();
  postApi('/api/settings',{language:code}).catch(()=>{});
  reloadLang();
}
async function warmCache(){
  const btn=document.getElementById('warm-btn');
  if(btn){btn.textContent='⏳';btn.style.opacity='.5';btn.style.pointerEvents='none';}
  try{
    const r=await postApi('/api/cache/warm',{});
    toast(t('warmCacheDone',r.warmed||0,r.skipped||0),'ok',4000);
    if(btn) btn.textContent='✓';
  }catch(e){toast('Error: '+e.message,'err');if(btn) btn.textContent='✕';}
  finally{if(btn){btn.style.opacity='';btn.style.pointerEvents='';}}
}
function applyCompact(){
  if(P.compact) document.body.classList.add('compact');
  else document.body.classList.remove('compact');
}

async function refreshApp(){
  try{
    // Clear service worker caches
    if('caches' in window){
      const names=await caches.keys();
      for(const n of names) await caches.delete(n);
    }
    // Unregister service worker
    if('serviceWorker' in navigator){
      const regs=await navigator.serviceWorker.getRegistrations();
      for(const r of regs) await r.unregister();
    }
  }catch(e){}
  // Clear view cache
  Object.keys(viewCache).forEach(k=>delete viewCache[k]);
  // Hard reload
  window.location.reload(true);
}

/* ── Theme toggle ── */
function toggleTheme(){
  P.theme=P.theme==='light'?'dark':'light';
  savePrefs();
  applyTheme(P.theme);
}
function applyTheme(theme){
  if(theme==='light'){
    document.documentElement.setAttribute('data-theme','light');
    document.querySelector('meta[name="theme-color"]').content='#0277bd';
  }else{
    document.documentElement.removeAttribute('data-theme');
    document.querySelector('meta[name="theme-color"]').content='#2dd4bf';
  }
}

/* ── Apply saved prefs on load ── */
applyTheme(P.theme||'dark');
applyCompact();

/* ── Init ── */
async function initLang(){
  try{
    // A device that never chose a language follows the server's default.
    try{
      const l=await api('/api/lang');
      if(l&&Array.isArray(l.available)) LANGS=l.available;
      if(!P.langSet&&l&&l.current) P.lang=l.current;
    }catch(e){}
    curLang=P.lang||'en';
    await loadLang(curLang);
  }catch(e){console.error('Lang init:',e);}
}
/* ── History navigation (swipe back support) ── */
let _fromPop=false;
history.replaceState({type:'list',tab:'logs'},'','#list');

window.addEventListener('popstate',function(e){
  const s=e.state;
  if(!s) return;
  _fromPop=true;
  if(s.type==='list'){activeTab=s.tab||'logs';if(activeTab==='engine')showEngine();else if(activeTab==='power')showPower();else if(activeTab==='settings')showSettings();else showList();}
  else if(s.type==='detail'&&s.fn){viewFile(s.fn);}
  else if(s.type==='voyage'&&s.vid){viewVoyage(s.vid);}
  else if(s.type==='settings'){showSettings();}
  else{showList();}
  _fromPop=false;
});

initLang().then(()=>{
  loadChips();showList();
  // Preload avg fuel consumption for day-log estimates
  api('/api/engine').then(e=>{window._engAvgConsumption=e.avgConsumption||null;}).catch(()=>{});
});
setInterval(loadChips,15000);

/* ── PWA Service Worker ── */
if('serviceWorker' in navigator){navigator.serviceWorker.register('/sw.js').catch(()=>{});}

/* ── Offline detection ── */
function updateOnlineStatus(){
  const bar=document.getElementById('offline-bar');
  if(bar) bar.style.display=navigator.onLine?'none':'block';
}
window.addEventListener('online',updateOnlineStatus);
window.addEventListener('offline',updateOnlineStatus);
updateOnlineStatus();

/* ════════════════════════════════════════════════════
   CREW TAB
   ════════════════════════════════════════════════════ */
const CREW_ROLES=['skipper','mate','crew','guest'];
const CREW_ICONS={skipper:'👨‍✈️',mate:'🧭',crew:'⛵',guest:'🎫'};

/** Render the crew management tab with member list and add/edit forms. */
/** Open the crew form empty, for adding a new member — distinct from
 *  editCrew() which opens it pre-filled. Always resets crew-edit-id and
 *  all fields first: without this, clicking "add" after having clicked a
 *  pencil (then cancelling) reopened the form still full of the previous
 *  member's data. */
function showAddCrew(){
  document.getElementById('crew-edit-id').value='';
  document.getElementById('cr-name').value='';
  document.getElementById('cr-role').value='crew';
  document.getElementById('cr-cert').value='';
  const form=document.getElementById('crew-form');
  form.classList.remove('hidden');
  setTimeout(()=>form.scrollIntoView({behavior:'smooth',block:'nearest'}),50);
}
async function showCrew(){
  stopAuto();destroyMap();
  currentView={type:'list'};
  if(!_fromPop) history.pushState({type:'list',tab:'crew'},'','#list');
  const el=document.getElementById('app');
  el.innerHTML=renderTabs()+`<div class="loading">${t('loading')}</div>`;
  let crew;
  try{crew=await api('/api/crew');}catch(e){el.innerHTML=renderTabs()+`<div class="card"><div class="empty">${t('errorPrefix')}: ${esc(e.message)}</div></div>`;return;}
  let h=renderTabs();
  h+=`<div class="card"><div class="card-title">${t('crewList')}</div>`;
  if(crew.members.length){
    for(const m of crew.members){
      const icon=CREW_ICONS[m.role]||'⛵';
      const roleLabel=t('crewRole'+m.role.charAt(0).toUpperCase()+m.role.slice(1))||m.role;
      h+=`<div class="hist-item" id="crew-${m.id}">
        <span class="hist-icon">${icon}</span>
        <span class="flex-1"><b>${esc(m.name)}</b> — ${roleLabel}${m.cert?' <span class="meta-text">('+esc(m.cert)+')</span>':''}</span>
        <span class="ev-note-btn" onclick="editCrew('${m.id}')">✏️</span>
        <span class="ev-del action-btn" onclick="deleteCrew('${m.id}')">✕</span>
      </div>`;
    }
  } else {
    h+=`<div class="empty">${t('crewNoMembers')}</div>`;
  }
  h+=addBar(t('crewAdd'),"showAddCrew()");
  h+=`<div class="eng-form hidden" id="crew-form">
    <input type="hidden" id="crew-edit-id" value="">
    <div class="eng-form-row">
      <div><label class="eng-field-label">${t('crewName')}</label><input type="text" id="cr-name" placeholder="${t('crewName')}"></div>
      <div><label class="eng-field-label">${t('crewRole')}</label><select id="cr-role">
        ${CREW_ROLES.map(r=>`<option value="${r}">${CREW_ICONS[r]} ${t('crewRole'+r.charAt(0).toUpperCase()+r.slice(1))||r}</option>`).join('')}
      </select></div>
    </div>
    <div class="eng-form-row">
      <div><label class="eng-field-label">${t('crewCert')}</label><input type="text" id="cr-cert" placeholder="${t('crewCert')}"></div>
    </div>
    <div class="eng-form-row">
      <span class="btn btn-sm btn-blue" onclick="saveCrew()">✓</span>
      <span class="btn btn-sm" onclick="cancelCrewEdit()">✕</span>
    </div>
  </div></div>`;
  el.innerHTML=h;
  loadChips();
}

async function saveCrew(){
  const name=document.getElementById('cr-name').value.trim().substring(0,200);
  if(!name){toast(t('crewName')+'?','err');return;}
  const editId=document.getElementById('crew-edit-id').value;
  const data={
    name,
    role:document.getElementById('cr-role').value,
    cert:document.getElementById('cr-cert').value.trim().substring(0,500)
  };
  try{
    if(editId){data.action='update';data.id=editId;}
    else{data.action='add';}
    await postApi('/api/crew',data);
    toast('👤 ✓','ok',2000);showCrew();
  }catch(e){toast('Error: '+e.message,'err');}
}
function editCrew(id){
  api('/api/crew').then(crew=>{
    const m=crew.members.find(x=>x.id===id);
    if(!m) return;
    document.getElementById('crew-edit-id').value=id;
    document.getElementById('cr-name').value=m.name||'';
    document.getElementById('cr-role').value=m.role||'crew';
    document.getElementById('cr-cert').value=m.cert||'';
    const form=document.getElementById('crew-form');
    if(form){form.classList.remove('hidden');setTimeout(()=>form.scrollIntoView({behavior:'smooth',block:'nearest'}),50);}
  });
}
function cancelCrewEdit(){
  document.getElementById('crew-edit-id').value='';
  document.getElementById('crew-form').classList.add('hidden');
}
async function deleteCrew(id){
  if(!confirm('Delete?'))return;
  try{await postApi('/api/crew',{action:'delete',id});showCrew();}catch(e){toast('Error','err');}
}
