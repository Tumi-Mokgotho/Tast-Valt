import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, FieldValue } from "firebase-admin/firestore";

const PROJECT_ID = "task-vault1";
const json = (res, status, body) => { res.setHeader("Cache-Control", "no-store"); return res.status(status).json(body); };
const field = (doc, key) => doc?.[key] ?? "";
const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));

function services() {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) throw new Error("Firebase server credentials are not configured.");
  if (!getApps().length) {
    const account = JSON.parse(raw);
    initializeApp({ credential: cert({ projectId: account.project_id, clientEmail: account.client_email, privateKey: String(account.private_key || "").replace(/\\n/g, "\n") }), projectId: PROJECT_ID });
  }
  return { auth: getAuth(), db: getFirestore() };
}

export default async function handler(req, res) {
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); return json(res, 405, { error: "Method not allowed." }); }
  const origin = req.headers.origin;
  const ownOrigin = `${req.headers["x-forwarded-proto"] || "https"}://${req.headers.host || ""}`;
  if (!origin || origin !== ownOrigin) return json(res, 403, { error: "This request is not allowed." });
  if (!req.headers["content-type"]?.includes("application/json")) return json(res, 415, { error: "Expected JSON." });
  const token = String(req.headers.authorization || "").match(/^Bearer\s+(.+)$/i)?.[1];
  if (!token) return json(res, 401, { error: "Please sign in again." });
  const { taskId, event } = req.body || {};
  if (typeof taskId !== "string" || !taskId || taskId.length > 200 || !["assigned","submitted","approved","correction"].includes(event)) return json(res, 400, { error: "Invalid notification request." });

  try {
    const { auth, db } = services();
    const claims = await auth.verifyIdToken(token);
    const [actorSnap, taskSnap] = await Promise.all([db.collection("users").doc(claims.uid).get(), db.collection("tasks").doc(taskId).get()]);
    if (!actorSnap.exists || !taskSnap.exists) return json(res, 404, { error: "Task or account not found." });
    const actor = actorSnap.data(), task = taskSnap.data();
    if (actor.status !== "active" || !actor.companyId || actor.companyId !== task.companyId) return json(res, 403, { error: "Not allowed." });

    let recipientId, subject, message;
    if (event === "assigned") {
      if (actor.role !== "manager" || task.createdBy !== claims.uid || !task.assigneeId) return json(res, 403, { error: "Not allowed to send assignment notification." });
      recipientId = task.assigneeId; subject = "A new task has been assigned to you"; message = `You have been assigned “${task.title || "a task"}” in Task Vault.`;
    } else if (event === "submitted") {
      if (actor.role !== "employee" || task.assigneeId !== claims.uid || task.status !== "Submitted") return json(res, 403, { error: "Task has not been submitted by you." });
      recipientId = task.createdBy; subject = "A task is waiting for your review"; message = `${task.assigneeName || actor.fullName || "An employee"} submitted “${task.title || "a task"}” for review.`;
    } else {
      const expected = event === "approved" ? "Approved" : "Needs correction";
      if (actor.role !== "manager" || task.status !== expected) return json(res, 403, { error: "Task is not in the requested review status." });
      recipientId = task.assigneeId;
      subject = event === "approved" ? "Your task has been approved" : "Your task needs a correction";
      message = event === "approved" ? `Your task “${task.title || "a task"}” has been approved.` : `Your manager requested a correction to “${task.title || "a task"}”. Please sign in to Task Vault to review it.`;
    }
    if (!recipientId || recipientId === claims.uid) return json(res, 200, { success: true, skipped: true });
    const recipientSnap = await db.collection("users").doc(recipientId).get();
    if (!recipientSnap.exists) return json(res, 404, { error: "Recipient not found." });
    const recipient = recipientSnap.data();
    if (recipient.status !== "active" || recipient.companyId !== task.companyId || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(recipient.email || ""))) return json(res, 200, { success: true, skipped: true });
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) return json(res, 503, { error: "Add RESEND_API_KEY to Vercel to enable email notifications." });

    const updatedAt = task.updatedAt?.toMillis?.() || Date.now();
    const logId = `${taskId}_${event}_${updatedAt}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 200);
    const logRef = db.collection("taskNotificationLogs").doc(logId);
    const sent = await db.runTransaction(async tx => {
      const snap = await tx.get(logRef);
      if (snap.exists && snap.data().status === "sent") return true;
      tx.set(logRef, { taskId, event, companyId: task.companyId, recipientId, status: "sending", updatedAt: FieldValue.serverTimestamp() });
      return false;
    });
    if (sent) return json(res, 200, { success: true, duplicate: true });

    const taskUrl = new URL("/task-detail.html", ownOrigin); taskUrl.searchParams.set("id", taskId);
    const from = process.env.RESEND_FROM_EMAIL || "Task Vault <onboarding@resend.dev>";
    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from, to: [recipient.email], subject,
        text: `${message}\n\nOpen Task Vault: ${taskUrl}`,
        html: `<div style="font-family:Arial,sans-serif;line-height:1.6;color:#172033;max-width:600px;margin:auto;padding:28px"><strong>Task Vault</strong><h2>${escapeHtml(task.title || "Task update")}</h2><p>${escapeHtml(message)}</p><p><a href="${escapeHtml(taskUrl)}">Open task in Task Vault</a></p></div>`
      })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) {
      await logRef.set({ status: "failed", error: String(result.message || result.error || "Email send failed").slice(0,500), updatedAt: FieldValue.serverTimestamp() }, { merge: true });
      return json(res, 502, { error: result.message || result.error || "Resend could not send the email." });
    }
    await logRef.set({ status: "sent", emailId: result.id || null, updatedAt: FieldValue.serverTimestamp() }, { merge: true });
    return json(res, 200, { success: true });
  } catch (error) {
    console.error("Task Vault email notification:", error);
    const status = error.code === "auth/id-token-expired" || error.code === "auth/argument-error" ? 401 : 500;
    return json(res, status, { error: status === 401 ? "Session expired. Sign in again." : "Task Vault could not send the notification." });
  }
}