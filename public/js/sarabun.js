// public/js/sarabun.js
import { db, insertAuditLog } from "./firestore.js";
import {
  collection,
  doc,
  getDocs,
  setDoc,
  updateDoc,
  runTransaction,
  query,
  orderBy,
  arrayUnion,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";

// 🎯 รหัสเลขที่หนังสือออกของโรงเรียน (ปรับแก้ให้ตรงกับรหัสโรงเรียนได้ทันที)
const SCHOOL_OUTGOING_PREFIX = "ศธ 04237.24";

let currentUser = null;
let allSarabunDocs = [];
let committeesList = [];

// ============================================================================
// 1. ตรวจสอบสิทธิ์เข้าใช้งาน & แสดงโปรไฟล์บน Navbar
// ============================================================================
function initSarabunAuth() {
  const userSessionStr = sessionStorage.getItem("kbs_user");
  if (!userSessionStr) {
    window.location.href = "index.html";
    return false;
  }

  try {
    currentUser = JSON.parse(userSessionStr);
  } catch (e) {
    sessionStorage.removeItem("kbs_user");
    window.location.href = "index.html";
    return false;
  }

  const nameElem = document.getElementById("headerUserName");
  const posElem = document.getElementById("headerUserPosition");
  const roleElem = document.getElementById("headerUserRole");
  const imgElem = document.getElementById("headerUserImg");

  if (nameElem) nameElem.textContent = currentUser.name || "ผู้ใช้งาน";
  if (posElem) posElem.textContent = `ตำแหน่ง: ${currentUser.pos || currentUser.position || "บุคลากร"}`;
  if (roleElem) roleElem.textContent = `Role: ${(currentUser.role || "staff").toUpperCase()}`;
  if (imgElem && currentUser.picture) imgElem.src = currentUser.picture;

  // ตรวจสอบสิทธิ์ (Admin หรือผู้ที่มีสิทธิ์ kbsSaraban / kbsSarabun)
  const role = (currentUser.role || "").toLowerCase();
  const perms = Array.isArray(currentUser.general_permission) ? currentUser.general_permission : [];
  const hasAccess = role === "admin" || perms.includes("kbsSaraban") || perms.includes("kbsSarabun");

  if (!hasAccess) {
    Swal.fire({
      icon: "error",
      title: "ไม่มีสิทธิ์เข้าถึง",
      text: "คุณไม่ได้รับสิทธิ์เข้าถึงเมนูงานสารบรรณ",
      confirmButtonColor: "#0d233a"
    }).then(() => {
      window.location.href = "index.html";
    });
    return false;
  }

  return true;
}

// ============================================================================
// 2. โหลดรายชื่อบุคลากรจาก 'committees' สำหรับแทงหนังสือให้ผู้รับผิดชอบ
// ============================================================================
async function loadCommitteesDropdowns() {
  try {
    const snap = await getDocs(collection(db, "committees"));
    committeesList = [];

    snap.forEach((docSnap) => {
      const d = docSnap.data();
      committeesList.push({
        docId: docSnap.id,
        line_user_id: d.line_user_id || "",
        name: d.name || d.comm_name || "ไม่ระบุชื่อ",
        pos: d.pos || d.position || "-"
      });
    });

    committeesList.sort((a, b) => a.name.localeCompare(b.name, "th"));

    const selectIds = ["initialAssigneeSelect", "routeAssigneeSelect"];
    selectIds.forEach((id) => {
      const sel = document.getElementById(id);
      if (!sel) return;
      const defaultOpt = id === "initialAssigneeSelect"
        ? `<option value="">-- ยังไม่แทงเรื่อง (รอเสนอพิจารณา) --</option>`
        : `<option value="">-- ยังไม่ระบุผู้รับผิดชอบ --</option>`;

      sel.innerHTML = defaultOpt;
      committeesList.forEach((person) => {
        const opt = document.createElement("option");
        opt.value = person.docId;
        opt.textContent = `${person.name} (${person.pos})`;
        sel.appendChild(opt);
      });
    });
  } catch (error) {
    console.error("❌ โหลดรายชื่อบุคลากรล้มเหลว:", error);
  }
}

// ============================================================================
// 3. ออกเลขหนังสือรับ (IN) และ หนังสือออก (OUT) ตามวันที่ / ปี พ.ศ.
// ============================================================================
async function generateSarabunNumber(direction, docDateStr) {
  // คำนวณปี พ.ศ. จากวันที่เอกสารที่ผู้ใช้เลือก (docDateStr รูปแบบ YYYY-MM-DD)
  const dateObj = docDateStr ? new Date(`${docDateStr}T00:00:00`) : new Date();
  const thaiYear = dateObj.getFullYear() + 543;
  const dateCompact = (docDateStr || new Date().toISOString().slice(0, 10)).replace(/-/g, "");

  const counterDocId = direction === "IN"
    ? `sarabun_in_${thaiYear}`
    : `sarabun_out_${thaiYear}`;

  const counterRef = doc(db, "counters", counterDocId);

  const result = await runTransaction(db, async (transaction) => {
    const snap = await transaction.get(counterRef);
    let nextCount = 1;

    if (snap.exists()) {
      nextCount = (Number(snap.data().count) || 0) + 1;
    }

    transaction.set(counterRef, {
      direction: direction,
      year: thaiYear,
      count: nextCount,
      last_doc_date: docDateStr,
      updated_at: serverTimestamp()
    }, { merge: true });

    const padded = String(nextCount).padStart(4, "0");
    // รูปแบบเลขทะเบียนที่แสดงในเอกสาร
    const regNo = direction === "IN"
      ? `รับ ${padded}/${thaiYear}`
      : `${SCHOOL_OUTGOING_PREFIX}/${padded}`;

    // รหัส Document ID ใน Firestore (เรียงตามวันที่และเลขรันได้ชัดเจน)
    const docId = `${direction}_${dateCompact}_${padded}`;

    return { regNo, docId, runNumber: nextCount, thaiYear };
  });

  return result;
}

// ============================================================================
// 4. โหลดรายการหนังสือทั้งหมดจาก Firestore 'sarabun_docs'
// ============================================================================
async function loadSarabunDocs() {
  try {
    const q = query(collection(db, "sarabun_docs"), orderBy("created_at", "desc"));
    const snap = await getDocs(q);

    allSarabunDocs = [];
    snap.forEach((docSnap) => {
      allSarabunDocs.push({
        id: docSnap.id,
        ...docSnap.data()
      });
    });

    // เรียงตามวันที่เอกสาร (doc_date) ล่าสุดขึ้นก่อน แล้วตามเลขรันล่าสุด
    allSarabunDocs.sort((a, b) => {
      const dateCompare = (b.doc_date || "").localeCompare(a.doc_date || "");
      if (dateCompare !== 0) return dateCompare;
      return (Number(b.run_number) || 0) - (Number(a.run_number) || 0);
    });

    updateSarabunStats();
    renderIncomingTable();
    renderOutgoingTable();
  } catch (error) {
    console.error("❌ โหลดข้อมูลงานสารบรรณล้มเหลว:", error);
  }
}

function isAssignedToMe(docItem) {
  if (!docItem.assigned_to) return false;
  const myDocId = currentUser.docId || "";
  const myLineId = currentUser.line_user_id || currentUser.id || "";
  const myName = (currentUser.name || "").trim();

  return (
    (myDocId && docItem.assigned_to.docId === myDocId) ||
    (myLineId && docItem.assigned_to.line_user_id === myLineId) ||
    (myName && docItem.assigned_to.name === myName)
  );
}

function updateSarabunStats() {
  const inDocs = allSarabunDocs.filter((d) => d.direction === "IN");
  const outDocs = allSarabunDocs.filter((d) => d.direction === "OUT");
  const inPending = inDocs.filter((d) => (d.status || "pending") === "pending");
  const myAssigned = allSarabunDocs.filter((d) => isAssignedToMe(d) && d.status !== "completed");

  document.getElementById("stat-in-total").textContent = inDocs.length;
  document.getElementById("stat-in-pending").textContent = inPending.length;
  document.getElementById("stat-out-total").textContent = outDocs.length;
  document.getElementById("stat-my-assigned").textContent = myAssigned.length;
}

// ============================================================================
// 5. แสดงผลตารางหนังสือเข้า และ หนังสือออก
// ============================================================================
function renderIncomingTable() {
  const tbody = document.getElementById("incomingTableBody");
  if (!tbody) return;

  const keyword = (document.getElementById("searchIncoming")?.value || "").trim().toLowerCase();
  const dateFilter = document.getElementById("dateFilterIncoming")?.value || "";
  const statusFilter = document.getElementById("statusFilterIncoming")?.value || "all";

  const filtered = allSarabunDocs.filter((d) => {
    if (d.direction !== "IN") return false;
    if (dateFilter && d.doc_date !== dateFilter) return false;

    if (statusFilter === "mine") {
      if (!isAssignedToMe(d)) return false;
    } else if (statusFilter !== "all") {
      if ((d.status || "pending") !== statusFilter) return false;
    }

    if (keyword) {
      const pool = [
        d.reg_no,
        d.ref_no,
        d.from_org,
        d.subject,
        d.assigned_to?.name || ""
      ].join(" ").toLowerCase();
      if (!pool.includes(keyword)) return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" class="text-center text-muted py-5">ไม่พบรายการหนังสือเข้าตามเงื่อนไขที่ค้นหา</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered.map((d) => `
    <tr>
      <td>
        <span class="fw-bold text-primary small">${escapeHtml(d.reg_no)}</span>
        ${renderUrgencyBadge(d.urgency)}
      </td>
      <td class="small">${formatThaiDate(d.doc_date)}</td>
      <td class="small">
        <div class="fw-semibold text-dark">${escapeHtml(d.ref_no || "-")}</div>
        <div class="text-muted" style="font-size: 11px;">ลว. ${formatThaiDate(d.ref_date)}</div>
      </td>
      <td class="small">${escapeHtml(d.from_org || "-")}</td>
      <td class="small">
        <div class="fw-semibold text-dark">${escapeHtml(d.subject || "-")}</div>
        ${d.file_url ? `<a href="${escapeHtml(d.file_url)}" target="_blank" rel="noopener noreferrer" class="badge bg-light text-primary border text-decoration-none mt-1"><i class="bi bi-paperclip me-1"></i>ดูไฟล์แนบ</a>` : ""}
      </td>
      <td class="small">
        ${d.assigned_to?.name
          ? `<div class="fw-semibold text-dark"><i class="bi bi-person-check-fill text-primary me-1"></i>${escapeHtml(d.assigned_to.name)}</div>
             <div class="text-muted text-truncate" style="max-width: 170px; font-size: 11px;" title="${escapeHtml(d.latest_command || "")}">${escapeHtml(d.latest_command || "")}</div>`
          : `<span class="text-muted fst-italic">ยังไม่แทงเรื่อง</span>`}
      </td>
      <td>${renderStatusBadge(d.status)}</td>
      <td class="text-center">
        <button type="button" class="btn btn-outline-primary btn-sm fw-semibold px-2" onclick="openRouteDocModal('${d.id}')">
          <i class="bi bi-send-check me-1"></i>แทงเรื่อง
        </button>
      </td>
    </tr>
  `).join("");
}

function renderOutgoingTable() {
  const tbody = document.getElementById("outgoingTableBody");
  if (!tbody) return;

  const keyword = (document.getElementById("searchOutgoing")?.value || "").trim().toLowerCase();
  const dateFilter = document.getElementById("dateFilterOutgoing")?.value || "";
  const statusFilter = document.getElementById("statusFilterOutgoing")?.value || "all";

  const filtered = allSarabunDocs.filter((d) => {
    if (d.direction !== "OUT") return false;
    if (dateFilter && d.doc_date !== dateFilter) return false;

    if (statusFilter === "mine") {
      if (!isAssignedToMe(d)) return false;
    } else if (statusFilter !== "all") {
      if ((d.status || "pending") !== statusFilter) return false;
    }

    if (keyword) {
      const pool = [
        d.reg_no,
        d.to_org,
        d.subject,
        d.assigned_to?.name || ""
      ].join(" ").toLowerCase();
      if (!pool.includes(keyword)) return false;
    }
    return true;
  });

  if (filtered.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" class="text-center text-muted py-5">ไม่พบรายการหนังสือออกตามเงื่อนไขที่ค้นหา</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered.map((d) => `
    <tr>
      <td><span class="fw-bold text-success small">${escapeHtml(d.reg_no)}</span></td>
      <td class="small">${formatThaiDate(d.doc_date)}</td>
      <td class="small">${escapeHtml(d.to_org || "-")}</td>
      <td class="small">
        <div class="fw-semibold text-dark">${escapeHtml(d.subject || "-")}</div>
        ${d.file_url ? `<a href="${escapeHtml(d.file_url)}" target="_blank" rel="noopener noreferrer" class="badge bg-light text-success border text-decoration-none mt-1"><i class="bi bi-paperclip me-1"></i>ดูไฟล์แนบ</a>` : ""}
      </td>
      <td>${renderUrgencyBadge(d.urgency, true)}</td>
      <td class="small">
        ${d.assigned_to?.name
          ? `<div class="fw-semibold text-dark"><i class="bi bi-person-badge text-success me-1"></i>${escapeHtml(d.assigned_to.name)}</div>
             <div class="text-muted text-truncate" style="max-width: 160px; font-size: 11px;">${escapeHtml(d.latest_command || "")}</div>`
          : `<span class="text-muted fst-italic">ยังไม่ระบุ</span>`}
      </td>
      <td>${renderStatusBadge(d.status)}</td>
      <td class="text-center">
        <button type="button" class="btn btn-outline-success btn-sm fw-semibold px-2" onclick="openRouteDocModal('${d.id}')">
          <i class="bi bi-send-check me-1"></i>จัดการ
        </button>
      </td>
    </tr>
  `).join("");
}

function renderUrgencyBadge(urgency, showNormal = false) {
  if (!urgency || urgency === "ปกติ") {
    return showNormal ? `<span class="badge bg-light text-dark border">ปกติ</span>` : "";
  }
  const color = urgency === "ด่วนที่สุด" ? "bg-danger" : (urgency === "ด่วนมาก" ? "bg-warning text-dark" : "bg-info text-dark");
  return `<div><span class="badge ${color}" style="font-size: 10px;">${escapeHtml(urgency)}</span></div>`;
}

function renderStatusBadge(status) {
  const map = {
    pending: '<span class="badge bg-warning text-dark">รอแทงเรื่อง</span>',
    assigned: '<span class="badge bg-info text-dark">แทงเรื่องแล้ว</span>',
    completed: '<span class="badge bg-success">เสร็จสิ้น</span>'
  };
  return map[status] || map.pending;
}

// ============================================================================
// 6. เปิด Modal ลงทะเบียนหนังสือเข้า (IN) หรือ ออกเลขหนังสือออก (OUT)
// ============================================================================
window.openNewDocModal = function (direction) {
  const form = document.getElementById("newDocForm");
  form.reset();

  document.getElementById("docDirection").value = direction;
  const todayStr = new Date().toISOString().slice(0, 10);
  document.getElementById("docDateInput").value = todayStr;

  const isIncoming = direction === "IN";
  document.getElementById("newDocModalTitle").innerHTML = isIncoming
    ? `<i class="bi bi-box-arrow-in-down me-2 text-warning"></i>ลงทะเบียนหนังสือเข้า (ออกเลขทะเบียนรับตามวันที่)`
    : `<i class="bi bi-box-arrow-up me-2 text-warning"></i>ออกเลขทะเบียนหนังสือออก (${SCHOOL_OUTGOING_PREFIX}/...)`;

  document.getElementById("lblDocDate").innerHTML = isIncoming
    ? `วันที่ลงรับหนังสือ <span class="text-danger">*</span>`
    : `วันที่ออกหนังสือ <span class="text-danger">*</span>`;

  // ปรับช่องข้อมูลให้เหมาะกับประเภทหนังสือ
  document.getElementById("groupRefNo").hidden = !isIncoming;
  document.getElementById("groupRefDate").hidden = !isIncoming;

  const fromInput = document.getElementById("docFromInput");
  const toInput = document.getElementById("docToInput");

  if (isIncoming) {
    fromInput.value = "";
    fromInput.required = true;
    toInput.value = "ผู้อำนวยการโรงเรียนกาญจนาภิเษกวิทยาลัย กระบี่";
  } else {
    fromInput.value = "โรงเรียนกาญจนาภิเษกวิทยาลัย กระบี่";
    fromInput.required = false;
    toInput.value = "";
  }

  bootstrap.Modal.getOrCreateInstance(document.getElementById("newDocModal")).show();
};

async function handleSaveNewDoc(event) {
  event.preventDefault();

  const direction = document.getElementById("docDirection").value;
  const docDate = document.getElementById("docDateInput").value;
  const urgency = document.getElementById("docUrgencyInput").value;
  const refNo = document.getElementById("docRefNoInput").value.trim();
  const refDate = document.getElementById("docRefDateInput").value;
  const fromOrg = document.getElementById("docFromInput").value.trim();
  const toOrg = document.getElementById("docToInput").value.trim();
  const subject = document.getElementById("docSubjectInput").value.trim();
  const fileUrl = document.getElementById("docFileUrlInput").value.trim();

  const assigneeDocId = document.getElementById("initialAssigneeSelect").value;
  const initialCommand = document.getElementById("initialCommandInput").value.trim();

  if (!docDate || !subject) {
    Swal.fire("ข้อมูลไม่ครบถ้วน", "กรุณาระบุวันที่เอกสารและชื่อเรื่อง", "warning");
    return;
  }

  const btnSave = document.getElementById("btnSaveNewDoc");
  btnSave.disabled = true;
  btnSave.innerHTML = `<span class="spinner-border spinner-border-sm me-1"></span>กำลังออกเลข...`;

  try {
    // 1. ออกเลขหนังสือรับ / หนังสือออก ตามวันที่ที่เลือก
    const { regNo, docId, runNumber, thaiYear } = await generateSarabunNumber(direction, docDate);

    // 2. เตรียมข้อมูลการแทงหนังสือ (ถ้าเลือกผู้รับผิดชอบทันที)
    let assignedObj = null;
    const historyArr = [];
    let initialStatus = "pending";

    if (assigneeDocId) {
      const person = committeesList.find((p) => p.docId === assigneeDocId);
      if (person) {
        assignedObj = {
          docId: person.docId,
          line_user_id: person.line_user_id,
          name: person.name,
          pos: person.pos
        };
        initialStatus = "assigned";
        const cmdText = initialCommand || "เพื่อโปรดทราบ / ดำเนินการ";
        historyArr.push({
          from_name: currentUser.name || "งานสารบรรณ",
          to_name: person.name,
          command: cmdText,
          status: "assigned",
          time_str: new Date().toLocaleString("th-TH", { dateStyle: "short", timeStyle: "short" })
        });
      }
    }

    const docPayload = {
      id: docId,
      direction: direction, // 'IN' หรือ 'OUT'
      reg_no: regNo,
      run_number: runNumber,
      thai_year: thaiYear,
      doc_date: docDate,
      urgency: urgency,
      ref_no: direction === "IN" ? refNo : regNo,
      ref_date: direction === "IN" ? refDate : docDate,
      from_org: fromOrg,
      to_org: toOrg,
      subject: subject,
      file_url: fileUrl,
      status: initialStatus,
      assigned_to: assignedObj,
      latest_command: initialCommand || (assignedObj ? "เพื่อโปรดทราบ / ดำเนินการ" : ""),
      routing_history: historyArr,
      created_by: {
        docId: currentUser.docId || "",
        line_user_id: currentUser.line_user_id || currentUser.id || "",
        name: currentUser.name || "เจ้าหน้าที่สารบรรณ"
      },
      created_at: serverTimestamp(),
      updated_at: serverTimestamp()
    };

    await setDoc(doc(db, "sarabun_docs", docId), docPayload);

    await insertAuditLog(
      direction === "IN" ? "CREATE_SARABUN_IN" : "CREATE_SARABUN_OUT",
      `ออกเลขทะเบียน ${regNo} วันที่ ${docDate} เรื่อง: ${subject}`,
      currentUser
    );

    bootstrap.Modal.getInstance(document.getElementById("newDocModal"))?.hide();

    Swal.fire({
      icon: "success",
      title: "ออกเลขทะเบียนสำเร็จ!",
      html: `เลขทะเบียนหนังสือของคุณคือ<br><h4 class="text-primary fw-bold mt-2">${escapeHtml(regNo)}</h4><small class="text-muted">ลงวันที่ ${formatThaiDate(docDate)}</small>`,
      confirmButtonColor: "#0d233a"
    });

    await loadSarabunDocs();
  } catch (error) {
    console.error("❌ บันทึกงานสารบรรณล้มเหลว:", error);
    Swal.fire("เกิดข้อผิดพลาด", error.message, "error");
  } finally {
    btnSave.disabled = false;
    btnSave.innerHTML = `<i class="bi bi-check2-circle me-1"></i> บันทึกและออกเลขทะเบียน`;
  }
}

// ============================================================================
// 7. แทงหนังสือให้ผู้รับผิดชอบ & บันทึกประวัติการส่งต่อ
// ============================================================================
window.openRouteDocModal = function (docId) {
  const item = allSarabunDocs.find((d) => d.id === docId);
  if (!item) return;

  document.getElementById("routeDocId").value = item.id;
  document.getElementById("routeModalRegNo").textContent = item.reg_no;
  document.getElementById("routeModalType").innerHTML = item.direction === "IN"
    ? `<span class="badge bg-primary">หนังสือเข้า</span>`
    : `<span class="badge bg-success">หนังสือออก</span>`;
  document.getElementById("routeModalDate").textContent = formatThaiDate(item.doc_date);
  document.getElementById("routeModalFrom").textContent = item.from_org || "-";
  document.getElementById("routeModalTo").textContent = item.to_org || "-";
  document.getElementById("routeModalSubject").textContent = item.subject || "-";

  const linkRow = document.getElementById("routeModalLinkRow");
  const linkAnchor = document.getElementById("routeModalFileLink");
  if (item.file_url) {
    linkAnchor.href = item.file_url;
    linkRow.hidden = false;
  } else {
    linkRow.hidden = true;
  }

  document.getElementById("routeAssigneeSelect").value = item.assigned_to?.docId || "";
  document.getElementById("routeStatusSelect").value = item.status || "pending";
  document.getElementById("routeNoteInput").value = "";

  // แสดงประวัติการแทงหนังสือ
  const historyBox = document.getElementById("routeHistoryBox");
  const history = Array.isArray(item.routing_history) ? item.routing_history : [];
  if (history.length === 0) {
    historyBox.innerHTML = `<span class="text-muted">ยังไม่มีประวัติการแทงหนังสือ</span>`;
  } else {
    historyBox.innerHTML = history.map((h) => `
      <div class="border-bottom pb-1 mb-1">
        <div class="d-flex justify-content-between">
          <span><strong class="text-primary">${escapeHtml(h.from_name || "-")}</strong> <i class="bi bi-arrow-right mx-1"></i> <strong class="text-success">${escapeHtml(h.to_name || "-")}</strong></span>
          <span class="text-muted" style="font-size: 11px;">${escapeHtml(h.time_str || "")}</span>
        </div>
        <div class="text-dark">คำสั่งการ: ${escapeHtml(h.command || "-")}</div>
      </div>
    `).join("");
  }

  bootstrap.Modal.getOrCreateInstance(document.getElementById("routeDocModal")).show();
};

// ปรับสถานะอัตโนมัติเมื่อเลือกผู้รับผิดชอบ
document.getElementById("routeAssigneeSelect")?.addEventListener("change", (e) => {
  const statusSelect = document.getElementById("routeStatusSelect");
  if (e.target.value && statusSelect && statusSelect.value === "pending") {
    statusSelect.value = "assigned";
  }
});

async function handleSaveRouteDoc(event) {
  event.preventDefault();

  const docId = document.getElementById("routeDocId").value;
  const assigneeDocId = document.getElementById("routeAssigneeSelect").value;
  const newStatus = document.getElementById("routeStatusSelect").value;
  const presetCmd = document.getElementById("routeActionPreset").value;
  const extraNote = document.getElementById("routeNoteInput").value.trim();

  const item = allSarabunDocs.find((d) => d.id === docId);
  if (!item) return;

  const btnSave = document.getElementById("btnSaveRouteDoc");
  btnSave.disabled = true;
  btnSave.innerHTML = `<span class="spinner-border spinner-border-sm me-1"></span>กำลังบันทึก...`;

  try {
    let assignedObj = item.assigned_to || null;
    if (assigneeDocId) {
      const person = committeesList.find((p) => p.docId === assigneeDocId);
      if (person) {
        assignedObj = {
          docId: person.docId,
          line_user_id: person.line_user_id,
          name: person.name,
          pos: person.pos
        };
      }
    } else {
      assignedObj = null;
    }

    const fullCommand = extraNote ? `${presetCmd} (${extraNote})` : presetCmd;

    const updatePayload = {
      status: newStatus,
      assigned_to: assignedObj,
      latest_command: fullCommand,
      updated_at: serverTimestamp(),
      routing_history: arrayUnion({
        from_name: currentUser.name || "ผู้ดำเนินการ",
        to_name: assignedObj ? assignedObj.name : "งานสารบรรณ",
        command: fullCommand,
        status: newStatus,
        time_str: new Date().toLocaleString("th-TH", { dateStyle: "short", timeStyle: "short" })
      })
    };

    await updateDoc(doc(db, "sarabun_docs", docId), updatePayload);

    await insertAuditLog(
      "ROUTE_SARABUN_DOC",
      `แทงหนังสือ ${item.reg_no} ถึง ${assignedObj ? assignedObj.name : "-"} : ${fullCommand}`,
      currentUser
    );

    bootstrap.Modal.getInstance(document.getElementById("routeDocModal"))?.hide();

    Swal.fire({
      icon: "success",
      title: "บันทึกการแทงหนังสือสำเร็จ",
      text: assignedObj ? `มอบหมายให้ ${assignedObj.name} เรียบร้อยแล้ว` : "อัปเดตสถานะหนังสือเรียบร้อยแล้ว",
      timer: 1600,
      showConfirmButton: false
    });

    await loadSarabunDocs();
  } catch (error) {
    console.error("❌ บันทึกการแทงหนังสือล้มเหลว:", error);
    Swal.fire("เกิดข้อผิดพลาด", error.message, "error");
  } finally {
    btnSave.disabled = false;
    btnSave.innerHTML = `<i class="bi bi-send-check me-1"></i> บันทึกการแทงหนังสือ`;
  }
}

// ============================================================================
// 8. Helper Functions & Initialization
// ============================================================================
function formatThaiDate(dateStr) {
  if (!dateStr) return "-";
  const parts = dateStr.split("-");
  if (parts.length !== 3) return dateStr;
  const months = ["ม.ค.", "ก.พ.", "มี.ค.", "เม.ย.", "พ.ค.", "มิ.ย.", "ก.ค.", "ส.ค.", "ก.ย.", "ต.ค.", "พ.ย.", "ธ.ค."];
  const day = parseInt(parts[2], 10);
  const month = months[parseInt(parts[1], 10) - 1] || parts[1];
  const thaiYear = parseInt(parts[0], 10) + 543;
  return `${day} ${month} ${thaiYear}`;
}

function escapeHtml(str) {
  if (!str) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function initializeSarabunPage() {
  if (!initSarabunAuth()) return;

  // Event กรองหนังสือเข้า
  document.getElementById("searchIncoming")?.addEventListener("input", renderIncomingTable);
  document.getElementById("dateFilterIncoming")?.addEventListener("change", renderIncomingTable);
  document.getElementById("statusFilterIncoming")?.addEventListener("change", renderIncomingTable);

  // Event กรองหนังสือออก
  document.getElementById("searchOutgoing")?.addEventListener("input", renderOutgoingTable);
  document.getElementById("dateFilterOutgoing")?.addEventListener("change", renderOutgoingTable);
  document.getElementById("statusFilterOutgoing")?.addEventListener("change", renderOutgoingTable);

  // Event ฟอร์ม Modal
  document.getElementById("newDocForm")?.addEventListener("submit", handleSaveNewDoc);
  document.getElementById("routeDocForm")?.addEventListener("submit", handleSaveRouteDoc);

  await loadCommitteesDropdowns();
  await loadSarabunDocs();
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initializeSarabunPage);
} else {
  initializeSarabunPage();
}