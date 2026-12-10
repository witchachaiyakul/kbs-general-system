// public/js/fixer.js
import "./auth-guard.js";
import { db, insertAuditLog } from "./firestore.js";
import {
  sendLinePush,
  getDriveImageUrl,
  buildActionCardFlex
} from "./line.js";
import {
  collection,
  doc,
  getDocs,
  updateDoc,
  query,
  orderBy,
  arrayUnion,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";

// 🎯 URL ของ Google Apps Script Web App
const GAS_UPLOAD_WEBAPP_URL = "https://script.google.com/macros/s/AKfycbzxSYnyWENRzLeAZofflP58HIecjkFqoueC4J09fvSAP1MOIpxfzJef18SxtZ1AcivxMg/exec";

// 🎯 URL หลักของเว็บจริง (ใช้สร้างลิงก์ปุ่มใน LINE เพื่อไม่ให้ติด localhost บนมือถือ)
const PUBLIC_BASE_URL = "https://kbs-gm.web.app";

let currentUser = null;
let allFixReports = [];
let doneSelectedFile = null;      // รูปถ่ายหลังซ่อมเสร็จ (บังคับ 1 ใบ)
let escalateSelectedFile = null;  // รูปถ่ายหน้างานกรณีซ่อมไม่ได้ (ไม่บังคับ)

// ============================================================================
// 1. ตรวจสอบสิทธิ์ช่างซ่อม (kbsFixer / admin) & แสดง Navbar
// ============================================================================
function initFixerAuth() {
  const userSessionStr = sessionStorage.getItem("kbs_user");
  if (!userSessionStr) {
    window.location.href = `${PUBLIC_BASE_URL}/?redirect=${encodeURIComponent(window.location.href)}`;
    return false;
  }

  try {
    currentUser = JSON.parse(userSessionStr);
  } catch (e) {
    sessionStorage.removeItem("kbs_user");
    window.location.href = `${PUBLIC_BASE_URL}/`;
    return false;
  }

  const nameElem = document.getElementById("headerUserName");
  const posElem = document.getElementById("headerUserPosition");
  const roleElem = document.getElementById("headerUserRole");
  const imgElem = document.getElementById("headerUserImg");

  if (nameElem) nameElem.textContent = currentUser.name || "ผู้ใช้งาน";
  if (posElem) posElem.textContent = `ตำแหน่ง: ${currentUser.pos || currentUser.position || "ช่างซ่อมบำรุง"}`;
  if (roleElem) roleElem.textContent = `Role: ${(currentUser.role || "staff").toUpperCase()}`;
  if (imgElem && currentUser.picture) imgElem.src = currentUser.picture;

  const role = (currentUser.role || "").toLowerCase();
  const perms = Array.isArray(currentUser.general_permission) ? currentUser.general_permission : [];
  const canAccessFixer = role === "admin" || perms.includes("kbsFixer") || perms.includes("kbsFixAdmin");

  if (!canAccessFixer) {
    Swal.fire({
      icon: "error",
      title: "ไม่มีสิทธิ์เข้าถึง",
      text: "คุณไม่ได้รับสิทธิ์เข้าถึงระบบปฏิบัติงานช่างซ่อมบำรุง",
      confirmButtonColor: "#0d233a"
    }).then(() => {
      window.location.href = "index.html";
    });
    return false;
  }

  return true;
}

// ============================================================================
// 2. สร้าง Modal สำหรับ "ซ่อมเสร็จแล้ว (1 รูป)" และ "ซ่อมไม่ได้ (ส่งต่อหัวหน้าอาคารสถานที่)"
// ============================================================================
function injectFixerModals() {
  if (document.getElementById("modalFixerDone")) return;

  const modalsHtml = `
    <!-- Modal 1: แจ้งว่าซ่อมเสร็จแล้ว (แนบรูป 1 ใบ) -->
    <div class="modal fade" id="modalFixerDone" tabindex="-1" aria-hidden="true">
      <div class="modal-dialog modal-dialog-centered">
        <div class="modal-content border-0 shadow">
          <div class="modal-header bg-success text-white">
            <h5 class="modal-title fw-bold">
              <i class="bi bi-check-circle-fill me-2"></i>แจ้งว่าซ่อมเสร็จแล้ว (<span id="doneModalWoId">-</span>)
            </h5>
            <button type="button" class="btn-close btn-close-white" data-bs-dismiss="modal"></button>
          </div>
          <form id="formFixerDone">
            <div class="modal-body">
              <input type="hidden" id="doneWorkWoId">
              <div class="p-2 rounded bg-light border mb-3 small">
                <div><strong>สถานที่:</strong> <span id="doneModalLocation">-</span></div>
                <div><strong>อาการที่แจ้ง:</strong> <span id="doneModalDetail">-</span></div>
              </div>

              <div class="mb-3">
                <label for="doneProofImage" class="form-label fw-bold">
                  แนบรูปถ่ายที่ซ่อมเสร็จแล้ว (บังคับ 1 ใบ) <span class="text-danger">*</span>
                </label>
                <input type="file" id="doneProofImage" class="form-control" accept="image/*" required>
                <div class="form-text text-success">เลือกหรือถ่ายภาพจุดที่ดำเนินการซ่อมเสร็จเรียบร้อยแล้วจำนวน 1 รูป</div>
                <div id="donePreviewBox" class="mt-2"></div>
              </div>

              <div class="mb-2">
                <label for="doneNoteInput" class="form-label fw-bold">รายละเอียดการซ่อม (เพิ่มเติม)</label>
                <textarea id="doneNoteInput" class="form-control" rows="2"
                  placeholder="ระบุสิ่งที่แก้ไขหรืออะไหล่ที่เปลี่ยน (ถ้ามี)..."></textarea>
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">ยกเลิก</button>
              <button type="submit" id="btnConfirmFixerDone" class="btn btn-success fw-bold px-4" disabled>
                <i class="bi bi-check2-circle me-1"></i>ยืนยันซ่อมเสร็จแล้ว
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>

    <!-- Modal 2: ซ่อมไม่ได้ -> ส่งต่อหัวหน้าอาคารสถานที่เข้าตรวจสอบ -->
    <div class="modal fade" id="modalFixerEscalate" tabindex="-1" aria-hidden="true">
      <div class="modal-dialog modal-dialog-centered">
        <div class="modal-content border-0 shadow">
          <div class="modal-header bg-danger text-white">
            <h5 class="modal-title fw-bold">
              <i class="bi bi-exclamation-octagon-fill me-2"></i>ซ่อมไม่ได้ - ส่งต่อหัวหน้าอาคารสถานที่ (<span id="escModalWoId">-</span>)
            </h5>
            <button type="button" class="btn-close btn-close-white" data-bs-dismiss="modal"></button>
          </div>
          <form id="formFixerEscalate">
            <div class="modal-body">
              <input type="hidden" id="escWorkWoId">
              <div class="p-2 rounded bg-light border mb-3 small">
                <div><strong>สถานที่:</strong> <span id="escModalLocation">-</span></div>
                <div><strong>อาการที่แจ้ง:</strong> <span id="escModalDetail">-</span></div>
              </div>

              <div class="alert alert-warning py-2 px-3 small">
                <i class="bi bi-bell-fill me-1"></i>ระบบจะบันทึกสถานะและส่งแจ้งเตือนไปยัง <strong>หัวหน้าอาคารสถานที่</strong> เพื่อเข้าตรวจสอบทันที
              </div>

              <div class="mb-3">
                <label for="escReasonInput" class="form-label fw-bold">
                  สาเหตุที่ซ่อมไม่ได้ / สิ่งที่ตรวจพบ <span class="text-danger">*</span>
                </label>
                <textarea id="escReasonInput" class="form-control" rows="3" required
                  placeholder="เช่น ต้องจัดซื้ออะไหล่เฉพาะทาง, ระบบไฟหลักขัดข้องต้องใช้ช่างภายนอก..."></textarea>
              </div>

              <div class="mb-2">
                <label for="escProofImage" class="form-label fw-bold">แนบรูปถ่ายหน้างานเพิ่มเติม (ถ้ามี)</label>
                <input type="file" id="escProofImage" class="form-control" accept="image/*">
                <div id="escPreviewBox" class="mt-2"></div>
              </div>
            </div>
            <div class="modal-footer">
              <button type="button" class="btn btn-secondary" data-bs-dismiss="modal">ยกเลิก</button>
              <button type="submit" id="btnConfirmFixerEscalate" class="btn btn-danger fw-bold px-4" disabled>
                <i class="bi bi-send-exclamation me-1"></i>ส่งต่อหัวหน้าอาคารสถานที่
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML("beforeend", modalsHtml);

  // Event listeners สำหรับ Modal ซ่อมเสร็จแล้ว
  document.getElementById("doneProofImage").addEventListener("change", (e) => {
    const file = Array.from(e.target.files || []).find((f) => f.type.startsWith("image/"));
    doneSelectedFile = file || null;
    const previewBox = document.getElementById("donePreviewBox");
    if (doneSelectedFile) {
      const url = URL.createObjectURL(doneSelectedFile);
      previewBox.innerHTML = `
        <div class="position-relative border rounded overflow-hidden" style="max-width: 220px;">
          <img src="${url}" class="w-100" style="height: 130px; object-fit: cover;" alt="preview">
          <span class="badge bg-success position-absolute bottom-0 start-0 m-1">รูปหลังซ่อม 1 ใบ</span>
        </div>`;
    } else {
      previewBox.innerHTML = "";
    }
    document.getElementById("btnConfirmFixerDone").disabled = !doneSelectedFile;
  });

  document.getElementById("formFixerDone").addEventListener("submit", handleConfirmFixerDone);

  // Event listeners สำหรับ Modal ซ่อมไม่ได้
  document.getElementById("escReasonInput").addEventListener("input", (e) => {
    document.getElementById("btnConfirmFixerEscalate").disabled = !e.target.value.trim();
  });

  document.getElementById("escProofImage").addEventListener("change", (e) => {
    const file = Array.from(e.target.files || []).find((f) => f.type.startsWith("image/"));
    escalateSelectedFile = file || null;
    const previewBox = document.getElementById("escPreviewBox");
    if (escalateSelectedFile) {
      const url = URL.createObjectURL(escalateSelectedFile);
      previewBox.innerHTML = `
        <div class="position-relative border rounded overflow-hidden" style="max-width: 220px;">
          <img src="${url}" class="w-100" style="height: 130px; object-fit: cover;" alt="preview">
          <span class="badge bg-danger position-absolute bottom-0 start-0 m-1">รูปหน้างาน</span>
        </div>`;
    } else {
      previewBox.innerHTML = "";
    }
  });

  document.getElementById("formFixerEscalate").addEventListener("submit", handleConfirmFixerEscalate);
}

// ============================================================================
// 3. โหลดรายการใบแจ้งซ่อมจาก Firestore 'fix_report'
// ============================================================================
async function loadFixerJobs() {
  const container = document.getElementById("fixerJobsContainer");
  if (!container) return;

  try {
    const q = query(collection(db, "fix_report"), orderBy("created_at", "desc"));
    const snap = await getDocs(q);

    allFixReports = [];
    snap.forEach((docSnap) => {
      const d = docSnap.data();
      allFixReports.push({
        id: docSnap.id,
        wo_id: d.wo_id || docSnap.id,
        ...d
      });
    });

    renderFixerJobCards();
  } catch (error) {
    console.error("❌ โหลดรายการงานช่างล้มเหลว:", error);
    container.innerHTML = `
      <div class="col-12">
        <div class="alert alert-danger">ไม่สามารถโหลดรายการงานซ่อมได้: ${error.message}</div>
      </div>
    `;
  }
}

function isAssignedToCurrentUser(report) {
  const myDocId = currentUser.docId || "";
  const myLineId = currentUser.line_user_id || currentUser.id || "";
  const myName = (currentUser.name || "").trim();

  if (Array.isArray(report.assigned_fixers) && report.assigned_fixers.length > 0) {
    const matched = report.assigned_fixers.some(
      (f) =>
        (myDocId && f.docId === myDocId) ||
        (myLineId && f.line_user_id === myLineId) ||
        (myName && f.name && myName.includes(f.name))
    );
    if (matched) return true;
  }

  if (report.assigned_to) {
    return (
      (myDocId && report.assigned_to.docId === myDocId) ||
      (myLineId && report.assigned_to.line_user_id === myLineId) ||
      (myName && report.assigned_to.name && myName.includes(report.assigned_to.name))
    );
  }

  return false;
}

// ============================================================================
// 4. แสดงการ์ดงานซ่อมพร้อมปุ่ม: รับทราบ / ซ่อมเสร็จแล้ว / ซ่อมไม่ได้
// ============================================================================
function renderFixerJobCards() {
  const container = document.getElementById("fixerJobsContainer");
  if (!container) return;

  const isAdmin = (currentUser.role || "").toLowerCase() === "admin";
  const jobs = isAdmin ? [...allFixReports] : allFixReports.filter(isAssignedToCurrentUser);

  const statusPriority = { assigned: 1, acknowledged: 2, pending: 3, escalated: 4, done: 5, cancelled: 6 };
  jobs.sort((a, b) => (statusPriority[a.status] || 9) - (statusPriority[b.status] || 9));

  if (jobs.length === 0) {
    container.innerHTML = `
      <div class="col-12">
        <div class="card border-0 shadow-sm py-5 text-center text-muted">
          <i class="bi bi-clipboard-check fs-1 mb-2 text-secondary"></i>
          <div class="fw-semibold">ยังไม่มีรายการงานซ่อมที่ได้รับมอบหมาย</div>
        </div>
      </div>
    `;
    return;
  }

  const statusBadge = {
    pending: '<span class="badge bg-warning text-dark">รอจ่ายงาน</span>',
    assigned: '<span class="badge bg-warning text-dark"><i class="bi bi-bell-fill me-1"></i>งานใหม่ (รอรับทราบ)</span>',
    acknowledged: '<span class="badge bg-primary"><i class="bi bi-check2-all me-1"></i>รับทราบแล้ว</span>',
    escalated: '<span class="badge bg-danger"><i class="bi bi-arrow-up-right-circle me-1"></i>ส่งต่อหัวหน้าอาคารสถานที่</span>',
    done: '<span class="badge bg-success"><i class="bi bi-check-circle-fill me-1"></i>ซ่อมเสร็จแล้ว</span>',
    cancelled: '<span class="badge bg-secondary">ยกเลิก</span>'
  };

  container.innerHTML = jobs.map((d) => {
    const dateStr = d.created_at?.toDate
      ? d.created_at.toDate().toLocaleString("th-TH", { dateStyle: "short", timeStyle: "short" })
      : "-";

    const reportImgCount = Array.isArray(d.images) ? d.images.length : 0;
    const fixerImgCount = Array.isArray(d.fixer_images) ? d.fixer_images.length : 0;
    const assignedName = Array.isArray(d.assigned_fixers) && d.assigned_fixers.length > 0
      ? d.assigned_fixers.map((f) => f.name).join(", ")
      : (d.assigned_to?.name || "ยังไม่ระบุช่าง");

    const isWaitingAck = d.status === "assigned" || d.status === "pending";
    const isCompletedOrEscalated = d.status === "done" || d.status === "escalated" || d.status === "cancelled";

    return `
      <div class="col-12 col-lg-6">
        <div class="card border-0 shadow-sm h-100 ${isWaitingAck ? "border-start border-4 border-warning" : ""}">
          <div class="card-header bg-white py-2 d-flex justify-content-between align-items-center">
            <div>
              <span class="fw-bold text-primary">${escapeHtml(d.wo_id)}</span>
              <span class="text-muted small ms-2"><i class="bi bi-clock me-1"></i>${dateStr}</span>
            </div>
            ${statusBadge[d.status] || statusBadge.assigned}
          </div>

          <div class="card-body">
            <h6 class="fw-bold text-dark mb-1">
              <i class="bi bi-geo-alt-fill text-danger me-1"></i>${escapeHtml(d.location || "-")}
            </h6>
            <p class="small text-secondary mb-2">${escapeHtml(d.detail || "-")}</p>

            <div class="d-flex flex-column gap-1 small text-muted mb-2">
              <span><i class="bi bi-person me-1"></i>ผู้แจ้ง: <strong>${escapeHtml(d.reporter_name || "-")}</strong></span>
              <span><i class="bi bi-wrench me-1"></i>ผู้รับผิดชอบ: <strong>${escapeHtml(assignedName)}</strong></span>
              ${d.acknowledged_by?.name ? `
                <span class="text-primary fw-semibold">
                  <i class="bi bi-check2-all me-1"></i>รับทราบแล้วโดย: ${escapeHtml(d.acknowledged_by.name)} (${escapeHtml(d.acknowledged_time_str || "")})
                </span>
              ` : ""}
            </div>

            ${d.admin_comment ? `
              <div class="alert alert-warning py-2 px-3 small mb-2">
                <i class="bi bi-chat-left-quote-fill me-1"></i><strong>คำสั่งเพิ่มเติม:</strong> ${escapeHtml(d.admin_comment)}
              </div>
            ` : ""}

            ${d.fixer_note ? `
              <div class="alert ${d.status === "escalated" ? "alert-danger" : "alert-success"} py-2 px-3 small mb-2">
                <i class="bi bi-card-text me-1"></i><strong>บันทึกช่าง:</strong> ${escapeHtml(d.fixer_note)}
              </div>
            ` : ""}
          </div>

          <div class="card-footer bg-white py-2">
            <!-- แถวปุ่มดูรูปภาพ -->
            <div class="d-flex gap-2 mb-2">
              <button type="button" class="btn btn-outline-primary btn-sm"
                      onclick="viewFixerImages('${d.wo_id}', 'report')" ${reportImgCount === 0 ? "disabled" : ""}>
                <i class="bi bi-images me-1"></i>รูปแจ้งซ่อม (${reportImgCount})
              </button>
              ${fixerImgCount > 0 ? `
                <button type="button" class="btn btn-outline-success btn-sm"
                        onclick="viewFixerImages('${d.wo_id}', 'fixer')">
                  <i class="bi bi-camera-fill me-1"></i>รูปหลังซ่อม (${fixerImgCount})
                </button>
              ` : ""}
            </div>

            <!-- แถวปุ่มดำเนินการของช่าง -->
            <div class="d-flex flex-wrap gap-2 pt-2 border-top">
              ${isWaitingAck ? `
                <button type="button" class="btn btn-warning btn-sm fw-bold flex-fill"
                        onclick="acknowledgeFixOrder('${d.wo_id}')">
                  <i class="bi bi-hand-thumbs-up-fill me-1"></i>กดรับทราบงานซ่อม
                </button>
              ` : `
                <button type="button" class="btn btn-outline-primary btn-sm fw-semibold" disabled>
                  <i class="bi bi-check2-all me-1"></i>รับทราบแล้ว
                </button>
              `}

              ${!isCompletedOrEscalated ? `
                <button type="button" class="btn btn-success btn-sm fw-bold flex-fill"
                        onclick="openFixerDoneModal('${d.wo_id}')">
                  <i class="bi bi-check-circle-fill me-1"></i>แจ้งว่าซ่อมเสร็จแล้ว
                </button>

                <button type="button" class="btn btn-outline-danger btn-sm fw-bold flex-fill"
                        onclick="openFixerEscalateModal('${d.wo_id}')">
                  <i class="bi bi-exclamation-octagon me-1"></i>ซ่อมไม่ได้
                </button>
              ` : ""}
            </div>
          </div>
        </div>
      </div>
    `;
  }).join("");
}

// ============================================================================
// 5. กดรับทราบงานซ่อม -> เปลี่ยนสถานะเป็น "รับทราบแล้ว" (acknowledged)
// ============================================================================
window.acknowledgeFixOrder = async function (woId) {
  const report = allFixReports.find((r) => r.wo_id === woId);
  if (!report) return;

  const timeStr = new Date().toLocaleString("th-TH", { dateStyle: "short", timeStyle: "short" });

  try {
    await updateDoc(doc(db, "fix_report", woId), {
      status: "acknowledged", // รับทราบแล้ว
      acknowledged_by: {
        docId: currentUser.docId || "",
        line_user_id: currentUser.line_user_id || currentUser.id || "",
        name: currentUser.name || "ช่างซ่อมบำรุง"
      },
      acknowledged_time_str: timeStr,
      acknowledged_at: serverTimestamp(),
      updated_at: serverTimestamp(),
      comments: arrayUnion({
        by_name: currentUser.name || "ช่างซ่อมบำรุง",
        by_role: "FIXER",
        message: "กดรับทราบงานซ่อม (รับทราบแล้ว)",
        time_str: timeStr
      })
    });

    await insertAuditLog("ACK_FIX_ORDER", `ช่าง ${currentUser.name} กดรับทราบงานซ่อม ${woId} (รับทราบแล้ว)`, currentUser);

    Swal.fire({
      icon: "success",
      title: "รับทราบแล้ว!",
      text: `บันทึกสถานะ "รับทราบแล้ว" สำหรับใบงาน ${woId} เรียบร้อย`,
      timer: 1500,
      showConfirmButton: false
    });

    await loadFixerJobs();
  } catch (error) {
    console.error("❌ กดรับทราบงานล้มเหลว:", error);
    Swal.fire("เกิดข้อผิดพลาด", error.message, "error");
  }
};

// ============================================================================
// 6. แจ้งว่าซ่อมเสร็จแล้ว (แนบรูปถ่ายหลังซ่อม 1 ใบ -> เปลี่ยนสถานะเป็น done)
// ============================================================================
window.openFixerDoneModal = function (woId) {
  const report = allFixReports.find((r) => r.wo_id === woId);
  if (!report) return;

  doneSelectedFile = null;
  document.getElementById("doneWorkWoId").value = report.wo_id;
  document.getElementById("doneModalWoId").textContent = report.wo_id;
  document.getElementById("doneModalLocation").textContent = report.location || "-";
  document.getElementById("doneModalDetail").textContent = report.detail || "-";
  document.getElementById("doneProofImage").value = "";
  document.getElementById("donePreviewBox").innerHTML = "";
  document.getElementById("doneNoteInput").value = "";
  document.getElementById("btnConfirmFixerDone").disabled = true;

  bootstrap.Modal.getOrCreateInstance(document.getElementById("modalFixerDone")).show();
};

async function handleConfirmFixerDone(event) {
  event.preventDefault();

  const woId = document.getElementById("doneWorkWoId").value;
  const noteText = document.getElementById("doneNoteInput").value.trim() || "ดำเนินการซ่อมแซมเรียบร้อยแล้ว";
  const report = allFixReports.find((r) => r.wo_id === woId);

  if (!report || !doneSelectedFile) {
    Swal.fire("กรุณาแนบรูปภาพ", "กรุณาแนบรูปถ่ายที่ซ่อมเสร็จแล้วจำนวน 1 ใบ", "warning");
    return;
  }

  Swal.fire({
    title: "กำลังบันทึกปิดงานซ่อม...",
    html: "กำลังอัปโหลดรูปถ่ายหลังซ่อม 1 ใบและอัปเดตสถานะ",
    allowOutsideClick: false,
    didOpen: () => Swal.showLoading()
  });

  try {
    const compressedFile = await compressImageToBase64(doneSelectedFile);
    const gasRes = await fetch(GAS_UPLOAD_WEBAPP_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({
        prefix: `${woId}_DONE`,
        files: [compressedFile]
      })
    });

    const gasResult = await gasRes.json();
    if (!gasResult.success) {
      throw new Error(gasResult.message || "อัปโหลดรูปภาพไปยัง Google Drive ล้มเหลว");
    }

    const timeStr = new Date().toLocaleString("th-TH", { dateStyle: "short", timeStyle: "short" });
    const commentText = `[ซ่อมเสร็จแล้ว] ${noteText}`;

    await updateDoc(doc(db, "fix_report", woId), {
      status: "done", // ซ่อมเสร็จแล้ว
      fixer_note: noteText,
      fixer_images: gasResult.files,
      completed_by: {
        docId: currentUser.docId || "",
        line_user_id: currentUser.line_user_id || currentUser.id || "",
        name: currentUser.name || "ช่างซ่อมบำรุง"
      },
      completed_at: serverTimestamp(),
      updated_at: serverTimestamp(),
      comments: arrayUnion({
        by_name: currentUser.name || "ช่างซ่อมบำรุง",
        by_role: "FIXER",
        message: commentText,
        time_str: timeStr
      })
    });

    // แจ้ง LINE กลับไปยังผู้แจ้งซ่อม
    if (report.line_user_id) {
      const doneCard = buildActionCardFlex({
        altText: `✅ ซ่อมเสร็จแล้ว (${woId}) - ${report.location}`,
        title: `✅ ซ่อมเสร็จแล้ว (${woId})`,
        titleColor: "#198754",
        heroImageUrl: getDriveImageUrl(gasResult.files[0]),
        lines: [
          { text: `📍 สถานที่: ${report.location}`, bold: true },
          { text: `🔧 ผู้ซ่อม: ${currentUser.name || "ช่างซ่อมบำรุง"}` },
          { text: `📝 รายละเอียด: ${noteText}` }
        ],
        buttons: [
          { label: "ดูรายการแจ้งซ่อม", uri: `${PUBLIC_BASE_URL}/fix-report.html`, style: "primary", color: "#198754" }
        ]
      });
      await sendLinePush(report.line_user_id, [doneCard]);
    }

    await insertAuditLog("FIXER_DONE_WORK", `ช่างแจ้งซ่อมเสร็จแล้ว ใบงาน ${woId}: ${noteText}`, currentUser);

    bootstrap.Modal.getInstance(document.getElementById("modalFixerDone"))?.hide();

    Swal.fire({
      icon: "success",
      title: "บันทึกซ่อมเสร็จแล้ว!",
      text: `อัปเดตสถานะใบงาน ${woId} เป็น "ซ่อมเสร็จแล้ว" เรียบร้อย`,
      confirmButtonColor: "#198754"
    });

    await loadFixerJobs();
  } catch (error) {
    console.error("❌ บันทึกซ่อมเสร็จล้มเหลว:", error);
    Swal.fire("เกิดข้อผิดพลาด", error.message, "error");
  }
}

// ============================================================================
// 7. ซ่อมไม่ได้ -> ส่งต่อหัวหน้าอาคารสถานที่เข้าตรวจสอบ + แจ้งเตือน LINE
// ============================================================================
window.openFixerEscalateModal = function (woId) {
  const report = allFixReports.find((r) => r.wo_id === woId);
  if (!report) return;

  escalateSelectedFile = null;
  document.getElementById("escWorkWoId").value = report.wo_id;
  document.getElementById("escModalWoId").textContent = report.wo_id;
  document.getElementById("escModalLocation").textContent = report.location || "-";
  document.getElementById("escModalDetail").textContent = report.detail || "-";
  document.getElementById("escReasonInput").value = "";
  document.getElementById("escProofImage").value = "";
  document.getElementById("escPreviewBox").innerHTML = "";
  document.getElementById("btnConfirmFixerEscalate").disabled = true;

  bootstrap.Modal.getOrCreateInstance(document.getElementById("modalFixerEscalate")).show();
};

// ค้นหาหัวหน้าอาคารสถานที่จาก Collection 'committees'
async function findBuildingHeadsFromDB() {
  const snap = await getDocs(collection(db, "committees"));
  const heads = [];

  snap.forEach((docSnap) => {
    const d = docSnap.data();
    const posText = String(d.pos || d.position || "").trim();
    const role = String(d.role || "").toLowerCase();
    const perms = Array.isArray(d.general_permission) ? d.general_permission : [];

    // ตรวจสอบจากตำแหน่ง "หัวหน้าอาคารสถานที่" หรือสิทธิ์ผู้ดูแลงานซ่อม (kbsFixAdmin)
    const isBuildingHead =
      posText.includes("หัวหน้าอาคารสถานที่") ||
      posText.includes("หัวหน้างานอาคารสถานที่") ||
      perms.includes("kbsFixAdmin") ||
      role === "admin";

    if (isBuildingHead && d.line_user_id) {
      heads.push({
        docId: docSnap.id,
        line_user_id: d.line_user_id,
        name: d.name || d.comm_name || "หัวหน้าอาคารสถานที่",
        pos: posText || "หัวหน้าอาคารสถานที่"
      });
    }
  });

  return heads;
}

async function handleConfirmFixerEscalate(event) {
  event.preventDefault();

  const woId = document.getElementById("escWorkWoId").value;
  const reasonText = document.getElementById("escReasonInput").value.trim();
  const report = allFixReports.find((r) => r.wo_id === woId);

  if (!report || !reasonText) {
    Swal.fire("กรุณาระบุสาเหตุ", "กรุณากรอกสาเหตุที่ซ่อมไม่ได้เพื่อให้หัวหน้าอาคารสถานที่ตรวจสอบ", "warning");
    return;
  }

  Swal.fire({
    title: "กำลังส่งต่อหัวหน้าอาคารสถานที่...",
    html: "กำลังบันทึกข้อมูลและส่งแจ้งเตือนไปยังหัวหน้าอาคารสถานที่",
    allowOutsideClick: false,
    didOpen: () => Swal.showLoading()
  });

  try {
    let uploadedFiles = [];
    if (escalateSelectedFile) {
      const compressedFile = await compressImageToBase64(escalateSelectedFile);
      const gasRes = await fetch(GAS_UPLOAD_WEBAPP_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({
          prefix: `${woId}_ESCALATE`,
          files: [compressedFile]
        })
      });
      const gasResult = await gasRes.json();
      if (gasResult.success && Array.isArray(gasResult.files)) {
        uploadedFiles = gasResult.files;
      }
    }

    const buildingHeads = await findBuildingHeadsFromDB();
    const headNames = buildingHeads.map((h) => h.name).join(", ") || "หัวหน้าอาคารสถานที่";
    const timeStr = new Date().toLocaleString("th-TH", { dateStyle: "short", timeStyle: "short" });
    const commentText = `[ซ่อมไม่ได้ - ส่งต่อหัวหน้าอาคารสถานที่] ${reasonText}`;

    const updatePayload = {
      status: "escalated", // ส่งต่อหัวหน้าอาคารสถานที่
      fixer_note: reasonText,
      escalated_to: buildingHeads,
      escalated_by: {
        docId: currentUser.docId || "",
        line_user_id: currentUser.line_user_id || currentUser.id || "",
        name: currentUser.name || "ช่างซ่อมบำรุง"
      },
      escalated_at: serverTimestamp(),
      updated_at: serverTimestamp(),
      comments: arrayUnion({
        by_name: currentUser.name || "ช่างซ่อมบำรุง",
        by_role: "FIXER",
        message: commentText,
        time_str: timeStr
      })
    };

    if (uploadedFiles.length > 0) {
      updatePayload.fixer_images = uploadedFiles;
    }

    await updateDoc(doc(db, "fix_report", woId), updatePayload);

    // ส่งแจ้งเตือนผ่าน LINE ไปยังหัวหน้าอาคารสถานที่
    const headLineIds = buildingHeads.map((h) => h.line_user_id).filter(Boolean);
    if (headLineIds.length > 0) {
      const heroImg = uploadedFiles[0] || report.images?.[0];
      const escalateCard = buildActionCardFlex({
        altText: `⚠️ ช่างแจ้งซ่อมไม่ได้ (${woId}) ส่งต่อหัวหน้าอาคารสถานที่`,
        title: `⚠️ ส่งต่อหัวหน้าอาคารสถานที่ (${woId})`,
        titleColor: "#DC3545",
        heroImageUrl: getDriveImageUrl(heroImg),
        lines: [
          { text: `📍 สถานที่: ${report.location}`, bold: true },
          { text: `🔧 ช่างผู้ตรวจ: ${currentUser.name || "ช่างซ่อมบำรุง"}` },
          { text: `📝 สาเหตุที่ซ่อมไม่ได้: ${reasonText}`, color: "#DC3545" },
          { text: `👤 ผู้แจ้งซ่อมเดิม: ${report.reporter_name || "-"}`, size: "xs", color: "#555555" }
        ],
        buttons: [
          { label: "🔍 เข้าตรวจสอบและจัดการต่อ", uri: `${PUBLIC_BASE_URL}/fix-admin.html`, style: "primary", color: "#DC3545" }
        ]
      });
      await sendLinePush(headLineIds, [escalateCard]);
    }

    await insertAuditLog("FIXER_ESCALATE_WORK", `ช่างส่งต่อใบงาน ${woId} ให้หัวหน้าอาคารสถานที่ (${headNames}): ${reasonText}`, currentUser);

    bootstrap.Modal.getInstance(document.getElementById("modalFixerEscalate"))?.hide();

    Swal.fire({
      icon: "success",
      title: "ส่งต่อหัวหน้าอาคารสถานที่เรียบร้อย!",
      text: `ระบบได้แจ้งเตือนไปยังหัวหน้าอาคารสถานที่เพื่อเข้าตรวจสอบใบงาน ${woId} แล้ว`,
      confirmButtonColor: "#0d233a"
    });

    await loadFixerJobs();
  } catch (error) {
    console.error("❌ ส่งต่อหัวหน้าอาคารสถานที่ล้มเหลว:", error);
    Swal.fire("เกิดข้อผิดพลาด", error.message, "error");
  }
}

// ============================================================================
// 8. ดูรูปภาพประกอบ & ย่อรูปก่อนอัปโหลด
// ============================================================================
window.viewFixerImages = function (woId, type = "report") {
  const report = allFixReports.find((r) => r.wo_id === woId);
  if (!report) return;

  const imgArray = type === "fixer" ? (report.fixer_images || []) : (report.images || []);
  const titlePrefix = type === "fixer" ? "รูปภาพจากช่างผู้ปฏิบัติงาน" : "รูปภาพจุดชำรุดที่แจ้งซ่อม";

  if (imgArray.length === 0) {
    Swal.fire("ไม่พบรูปภาพ", "ไม่มีรูปภาพในส่วนนี้", "info");
    return;
  }

  const imagesHtml = imgArray.map((img, idx) => {
    const displayUrl = getDriveImageUrl(img);
    const driveLink = img.webViewLink || img.url;

    return `
      <div class="col-12 col-md-6">
        <div class="card h-100 shadow-sm border">
          <a href="${driveLink}" target="_blank" rel="noopener noreferrer">
            <img src="${displayUrl}"
                 onerror="this.onerror=null; this.src='${img.url}';"
                 class="card-img-top"
                 style="height: 220px; object-fit: cover; background: #f8f9fa;"
                 alt="รูปที่ ${idx + 1}">
          </a>
          <div class="card-footer bg-white py-2 d-flex justify-content-between align-items-center">
            <span class="small text-muted">รูปที่ ${idx + 1}</span>
            <a href="${driveLink}" target="_blank" rel="noopener noreferrer" class="btn btn-sm btn-light border">
              <i class="bi bi-box-arrow-up-right me-1"></i>ขยายเต็มจอ
            </a>
          </div>
        </div>
      </div>
    `;
  }).join("");

  Swal.fire({
    title: `${titlePrefix} (${woId})`,
    html: `<div class="row g-3 text-start">${imagesHtml}</div>`,
    width: "820px",
    confirmButtonText: "ปิดหน้าต่าง",
    confirmButtonColor: "#0d233a"
  });
};

function compressImageToBase64(file, maxWidth = 1280, quality = 0.8) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        let width = img.width;
        let height = img.height;
        if (width > maxWidth) {
          height = Math.round((height * maxWidth) / width);
          width = maxWidth;
        }
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        canvas.getContext("2d").drawImage(img, 0, 0, width, height);

        const dataUrl = canvas.toDataURL("image/jpeg", quality);
        resolve({
          name: file.name,
          mimeType: "image/jpeg",
          base64: dataUrl.split(",")[1]
        });
      };
      img.onerror = reject;
      img.src = e.target.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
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

// ============================================================================
// 9. INITIALIZATION (รองรับการเปิดลิงก์ ?wo_id=...&ack=1 จาก LINE)
// ============================================================================
async function initializeFixerPage() {
  if (!initFixerAuth()) return;
  injectFixerModals();

  document.getElementById("btnRefreshFixer")?.addEventListener("click", loadFixerJobs);

  await loadFixerJobs();

  // หากกดปุ่ม "กดรับทราบงานซ่อม" มาจากแชท LINE (?wo_id=...&ack=1)
  const urlParams = new URLSearchParams(window.location.search);
  const targetWoId = urlParams.get("wo_id");
  const isAckIntent = urlParams.get("ack") === "1";

  if (targetWoId) {
    window.history.replaceState({}, document.title, window.location.pathname);

    const targetJob = allFixReports.find((r) => r.wo_id === targetWoId);
    if (targetJob && isAckIntent && (targetJob.status === "assigned" || targetJob.status === "pending")) {
      const confirmRes = await Swal.fire({
        icon: "question",
        title: `รับทราบงานซ่อม ${targetWoId}?`,
        html: `สถานที่: <strong>${escapeHtml(targetJob.location)}</strong><br>อาการ: ${escapeHtml(targetJob.detail)}`,
        showCancelButton: true,
        confirmButtonText: "✅ ยืนยันรับทราบแล้ว",
        cancelButtonText: "ดูรายการก่อน",
        confirmButtonColor: "#0d233a"
      });

      if (confirmRes.isConfirmed) {
        await window.acknowledgeFixOrder(targetWoId);
      }
    }
  }
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", initializeFixerPage);
} else {
  initializeFixerPage();
}