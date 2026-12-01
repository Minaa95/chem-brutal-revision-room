const API="/api/v1";
const $=id=>document.getElementById(id);
let classOptions=[];

async function api(path,options={}){
  const response=await fetch(API+path,{
    method:options.method||"GET",
    headers:{"content-type":"application/json"},
    body:options.body?JSON.stringify(options.body):undefined,
    cache:"no-store",
    credentials:"same-origin"
  });
  const data=await response.json().catch(()=>({}));
  if(!response.ok||data.ok===false)throw new Error(data.message||"Permintaan gagal (HTTP "+response.status+").");
  return data;
}

function fmt(value){
  if(!value)return "—";
  return new Date(value).toLocaleString("ms-MY",{timeZone:"Asia/Kuala_Lumpur"});
}
function showMessage(id,text,type){
  $(id).textContent=text||"";
  $(id).className="admin-message"+(type?" "+type:"");
}

async function loadClasses(){
  const data=await api("/admin/classes");
  classOptions=data.classes||[];
  const select=$("classSelect");
  const current=select.value;
  select.replaceChildren();
  const grouped=new Map();
  (data.classes||[]).forEach(x=>{
    if(!grouped.has(x.classCode))grouped.set(x.classCode,[]);
    grouped.get(x.classCode).push(x.sessionType);
  });
  for(const [code,types] of grouped){
    const option=document.createElement("option");
    option.value=code;
    option.textContent=code+" ("+types.join(", ")+")";
    select.appendChild(option);
  }
  if(current)select.value=current;
  updateTypesForClass();
  await loadReplacementDates();
}

function updateTypesForClass(){
  const classCode=$("classSelect").value;
  const types=[...new Set(classOptions.filter(x=>x.classCode===classCode).map(x=>x.sessionType))];
  const select=$("typeSelect");
  const current=select.value;
  select.replaceChildren();
  types.forEach(type=>{
    const option=document.createElement("option");
    option.value=type;
    option.textContent=type==="LECTURE"?"Kuliah":type==="TUTORIAL"?"Tutorial":"Amali";
    select.appendChild(option);
  });
  if(types.includes(current))select.value=current;
}

async function loadReplacementDates(){
  const select=$("replacementDate");
  select.replaceChildren();
  const placeholder=document.createElement("option");
  placeholder.value="";
  placeholder.textContent="Memuatkan tarikh BKP...";
  select.appendChild(placeholder);
  const classCode=$("classSelect").value;
  const type=$("typeSelect").value;
  if(!classCode||!type)return;
  try{
    const data=await api("/admin/replacement-dates?classCode="+encodeURIComponent(classCode)+"&type="+encodeURIComponent(type));
    const dates=(data.options&&data.options.dates)||[];
    select.replaceChildren();
    const first=document.createElement("option");
    first.value="";
    first.disabled=true;
    first.selected=true;
    first.textContent=dates.length?"Pilih satu atau lebih tarikh BKP asal":"Tiada tarikh BKP tersedia";
    select.appendChild(first);
    dates.forEach(date=>{
      const option=document.createElement("option");
      option.value=date;
      option.textContent=date;
      select.appendChild(option);
    });
  }catch(error){
    select.replaceChildren();
    const option=document.createElement("option");
    option.value="";
    option.textContent="Tarikh BKP tidak dapat dimuatkan";
    select.appendChild(option);
  }
}

async function loadOverview(){
  const data=await api("/admin/overview");
  const c=data.counts||{};
  $("mStudents").textContent=c.students??0;
  $("mEnrolments").textContent=c.enrolments??0;
  $("mAttendance").textContent=c.attendance??0;
  $("mManual").textContent=c.pendingManual??0;
  $("mBkp").textContent=c.pendingBkp??0;
}

async function loadOpenSessions(){
  const host=$("openSessions");
  host.replaceChildren();
  const data=await api("/admin/sessions/open");
  if(!(data.sessions||[]).length){
    const empty=document.createElement("div");empty.className="empty";empty.textContent="Tiada sesi gantian sedang dibuka.";host.appendChild(empty);return;
  }
  data.sessions.forEach(s=>{
    const item=document.createElement("article");item.className="admin-item";
    const main=document.createElement("div");main.className="admin-item-main";
    const title=document.createElement("strong");title.textContent=s.class_code+" · "+s.session_type;
    const detail=document.createElement("p");detail.textContent=s.session_date+" · "+fmt(s.starts_at)+" hingga "+fmt(s.ends_at)+" · BKP: "+(s.notes||"");
    main.append(title,detail);
    const actions=document.createElement("div");actions.className="admin-actions";
    const close=document.createElement("button");close.className="btn danger small";close.textContent="Tutup sesi";
    close.addEventListener("click",async()=>{
      close.disabled=true;
      try{await api("/admin/sessions/close",{method:"POST",body:{sessionId:s.id}});await refreshAll();}
      catch(e){alert(e.message);close.disabled=false;}
    });
    actions.appendChild(close);item.append(main,actions);host.appendChild(item);
  });
}

async function loadReviews(){
  const host=$("pendingReviews");host.replaceChildren();
  const data=await api("/admin/manual-review/pending");
  if(!(data.requests||[]).length){
    const empty=document.createElement("div");empty.className="empty";empty.textContent="Tiada permintaan semakan manual.";host.appendChild(empty);return;
  }
  data.requests.forEach(r=>{
    const item=document.createElement("article");item.className="admin-item";
    const main=document.createElement("div");main.className="admin-item-main";
    const title=document.createElement("strong");title.textContent=r.full_name+" · "+r.matric;
    const detail=document.createElement("p");
    detail.textContent=r.class_code+" · "+r.session_type+" · "+r.session_date+" · "+fmt(r.requested_at)+"\n"+(r.reason||"")+" · GPS: "+(r.gps_status||"—")+" · "+(r.gps_accuracy_m??"—")+" m";
    main.append(title,detail);
    const actions=document.createElement("div");actions.className="admin-actions";
    const approve=document.createElement("button");approve.className="btn primary small";approve.textContent="Luluskan";
    const reject=document.createElement("button");reject.className="btn danger small";reject.textContent="Tolak";
    async function decide(decision){
      approve.disabled=true;reject.disabled=true;
      const note=decision==="REJECTED"?prompt("Catatan penolakan (pilihan):")||"": "Diluluskan oleh pensyarah.";
      try{await api("/admin/manual-review/decision",{method:"POST",body:{requestId:r.request_id,decision,note}});await refreshAll();}
      catch(e){alert(e.message);approve.disabled=false;reject.disabled=false;}
    }
    approve.addEventListener("click",()=>decide("APPROVED"));
    reject.addEventListener("click",()=>decide("REJECTED"));
    actions.append(approve,reject);item.append(main,actions);host.appendChild(item);
  });
}

async function openManualSession(){
  const classCode=$("classSelect").value;
  const sessionType=$("typeSelect").value;
  const durationMinutes=Number($("duration").value);
  const replacementForDates=Array.from($("replacementDate").selectedOptions).map(option=>option.value).filter(Boolean);
  if(!classCode){showMessage("openSessionMessage","Tiada kelas aktif dalam roster.","error");return;}
  if(!replacementForDates.length){showMessage("openSessionMessage","Pilih sekurang-kurangnya satu tarikh BKP asal.","error");return;}
  if(replacementForDates.length>12){showMessage("openSessionMessage","Maksimum 12 tarikh BKP boleh dipilih.","error");return;}
  const button=$("openSessionButton");button.disabled=true;button.textContent="Membuka sesi...";
  try{
    const result=await api("/admin/sessions/manual",{method:"POST",body:{
      classCode,sessionType,durationMinutes,replacementForDates,notes:$("sessionNotes").value.trim()
    }});
    showMessage("openSessionMessage",result.message+" ID: "+result.sessionId,"success");
    $("sessionNotes").value="";
    Array.from($("replacementDate").options).forEach(option=>{option.selected=false;});
    if($("replacementDate").options.length)$("replacementDate").options[0].selected=true;
    await refreshAll();
  }catch(e){showMessage("openSessionMessage",e.message,"error");}
  finally{button.disabled=false;button.textContent="Buka sesi sekarang";}
}

async function refreshAll(){
  try{
    await Promise.all([loadOverview(),loadClasses(),loadOpenSessions(),loadReviews()]);
    $("adminDot").className="dot good";
    $("adminStatus").textContent="Akses pentadbir disahkan · Data dikemas kini";
  }catch(e){
    $("adminDot").className="dot bad";
    $("adminStatus").textContent=e.message;
  }
}

$("refreshAdmin").addEventListener("click",refreshAll);
$("openSessionButton").addEventListener("click",openManualSession);
$("classSelect").addEventListener("change",()=>{updateTypesForClass();loadReplacementDates();});
$("typeSelect").addEventListener("change",loadReplacementDates);
refreshAll();

let reportOffset = 0;
async function loadReport(offset = 0) {
  const report = $("reportType").value;
  const date = $("reportDate").value;
  const params = new URLSearchParams({ report, date, offset });
  const table = $("reportTable");
  try {
    const { records } = await api("/admin/report?" + params);
    if (report !== $("reportType").value || date !== $("reportDate").value) return;
    table.replaceChildren();
    if (records.length) {
      const keys = Object.keys(records[0]);
      const header = table.createTHead().insertRow();
      for (const key of keys) {
        const cell = document.createElement("th");
        cell.scope = "col";
        cell.textContent = key.replaceAll("_", " ");
        header.append(cell);
      }
      const body = table.createTBody();
      for (const record of records) {
        const row = body.insertRow();
        for (const key of keys) row.insertCell().textContent = record[key] ?? "—";
      }
    }
    reportOffset = offset;
    $("reportPrev").disabled = offset === 0;
    $("reportNext").disabled = records.length < 100;
    $("reportMessage").textContent = records.length ? (offset + 1) + "–" + (offset + records.length) : "Tiada rekod.";
  } catch (error) {
    $("reportMessage").textContent = error.message;
  }
}

$("reportLoad").addEventListener("click", () => loadReport());
$("reportType").addEventListener("change", () => loadReport());
$("reportDate").addEventListener("change", () => loadReport());
$("reportPrev").addEventListener("click", () => loadReport(Math.max(0, reportOffset - 100)));
$("reportNext").addEventListener("click", () => loadReport(reportOffset + 100));
$("refreshAdmin").addEventListener("click", () => loadReport());
$("overrideForm").addEventListener("submit", async event => {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  try {
    const result = await api("/admin/attendance/mark-present", {
      method: "POST",
      body: { sessionId: $("overrideSession").value, matric: $("overrideMatric").value, note: $("overrideNote").value }
    });
    $("overrideMessage").textContent = result.status === "RECORDED" ? "Kehadiran direkodkan." : "Kehadiran sudah direkodkan.";
    await Promise.all([loadReport(), refreshAll()]);
  } catch (error) {
    $("overrideMessage").textContent = error.message;
  } finally {
    button.disabled = false;
  }
});
loadReport();
setInterval(() => {
  if (!document.hidden && $("reportType").value === "alerts" && reportOffset === 0) loadReport();
}, 60000);
