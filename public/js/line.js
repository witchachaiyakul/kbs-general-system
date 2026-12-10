// public/js/line.js

// 🎯 URL ของ Google Apps Script Web App (ตัวรับคำสั่งส่ง LINE)
export const LINE_GATEWAY_URL = "https://script.google.com/macros/s/AKfycbzxSYnyWENRzLeAZofflP58HIecjkFqoueC4J09fvSAP1MOIpxfzJef18SxtZ1AcivxMg/exec";

/**
 * 1. ฟังก์ชันหลักสำหรับส่ง LINE Push / Multicast Message
 * @param {string|string[]} toLineUserIds - LINE User ID ผู้รับ (1 คน หรือหลายคน)
 * @param {Array<Object>} messages - อาเรย์ของ LINE Message Object (สูงสุด 5 บับเบิล)
 */
export async function sendLinePush(toLineUserIds, messages) {
  const targets = [...new Set(
    (Array.isArray(toLineUserIds) ? toLineUserIds : [toLineUserIds])
      .map((id) => String(id || "").trim())
      .filter((id) => id.startsWith("U"))
  )];

  if (targets.length === 0) {
    console.warn("⚠️ [LINE] ไม่พบ LINE User ID ปลายทางที่ลงทะเบียนไว้");
    return { success: false, message: "ไม่พบ LINE User ID ปลายทาง" };
  }

  if (!LINE_GATEWAY_URL.startsWith("https://script.google.com/")) {
    console.warn("⚠️ [LINE] ยังไม่ได้ตั้งค่า LINE_GATEWAY_URL");
    return { success: false, message: "ยังไม่ได้ตั้งค่า LINE_GATEWAY_URL" };
  }

  try {
    const res = await fetch(LINE_GATEWAY_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({
        action: "send_line_push",
        to: targets,
        messages: messages.slice(0, 5) // LINE API จำกัดสูงสุด 5 บับเบิลต่อครั้ง
      })
    });

    const result = await res.json();
    if (!result.success) {
      console.error("❌ [LINE] ส่งแจ้งเตือนไม่สำเร็จ:", result.message);
    }
    return result;
  } catch (error) {
    console.error("❌ [LINE] เชื่อมต่อ Gateway ล้มเหลว:", error);
    return { success: false, message: error.message };
  }
}

/**
 * 2. ตัวช่วยส่งข้อความตัวอักษรแบบเร็ว (ใช้ได้กับทุกระบบ)
 */
export async function sendLineText(toLineUserIds, text) {
  return await sendLinePush(toLineUserIds, [{ type: "text", text: String(text) }]);
}

/**
 * 3. ตัวช่วยแปลงไฟล์จาก Google Drive เป็น URL ที่แสดงใน LINE ได้เสถียร
 */
export function getDriveImageUrl(imgObj) {
  if (!imgObj) return "";
  if (imgObj.thumbnailUrl) return imgObj.thumbnailUrl;
  if (imgObj.fileId) return `https://drive.google.com/thumbnail?id=${imgObj.fileId}&sz=w1000`;
  return imgObj.url || "";
}

/**
 * 4. ตัวช่วยสร้างบับเบิลรูปภาพจากอาเรย์ไฟล์ Drive
 */
export function buildDriveImageMessages(images = [], maxCount = 4) {
  if (!Array.isArray(images)) return [];
  return images
    .slice(0, maxCount)
    .map((img) => getDriveImageUrl(img))
    .filter(Boolean)
    .map((url) => ({
      type: "image",
      originalContentUrl: url,
      previewImageUrl: url
    }));
}

/**
 * 5. ตัวช่วยสร้างการ์ด Flex Message แบบมีหัวข้อ + รายละเอียด + รูปภาพ + ปุ่มกด (ใช้ซ้ำได้ทุกระบบ)
 */
export function buildActionCardFlex({
  altText,
  title,
  titleColor = "#0D233A",
  heroImageUrl = "",
  lines = [],
  buttons = []
}) {
  const bubble = {
    type: "bubble",
    body: {
      type: "box",
      layout: "vertical",
      spacing: "sm",
      contents: [
        {
          type: "text",
          text: title,
          weight: "bold",
          size: "lg",
          color: titleColor,
          wrap: true
        },
        {
          type: "box",
          layout: "vertical",
          margin: "md",
          spacing: "xs",
          contents: lines.map((line) => ({
            type: "text",
            text: line.text,
            size: line.size || "sm",
            weight: line.bold ? "bold" : "regular",
            color: line.color || "#333333",
            wrap: true
          }))
        }
      ]
    }
  };

  if (heroImageUrl) {
    bubble.hero = {
      type: "image",
      url: heroImageUrl,
      size: "full",
      aspectRatio: "16:9",
      aspectMode: "cover",
      ...(buttons[0]?.uri ? { action: { type: "uri", uri: buttons[0].uri } } : {})
    };
  }

  if (buttons.length > 0) {
    bubble.footer = {
      type: "box",
      layout: "vertical",
      spacing: "sm",
      contents: buttons.map((btn) => ({
        type: "button",
        style: btn.style || "primary",
        color: btn.color || "#0D233A",
        height: "sm",
        action: {
          type: "uri",
          label: btn.label,
          uri: btn.uri
        }
      }))
    };
  }

  return {
    type: "flex",
    altText: altText || title,
    contents: bubble
  };
}