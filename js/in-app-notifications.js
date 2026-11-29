// Task Vault — in-app notifications
import {
  addDoc, collection, doc, updateDoc, query, orderBy, limit,
  onSnapshot, serverTimestamp, where, getDocs, writeBatch
} from "https://www.gstatic.com/firebasejs/10.14.0/firebase-firestore.js";
import { auth, db } from "./firebase.js";

export async function createTaskInAppNotification({ taskId, taskTitle, companyId, recipientUid, event }) {
  const actor = auth.currentUser;
  if (!actor || !recipientUid || recipientUid === actor.uid) return;
  const messages = {
    assigned: ["New task assigned", `You have been assigned: ${taskTitle}`],
    submitted: ["Work submitted for review", `${taskTitle} is ready for your review.`],
    approved: ["Task approved", `Your task “${taskTitle}” has been approved.`],
    correction: ["Correction requested", `Your task “${taskTitle}” needs changes.`]
  };
  const content = messages[event];
  if (!content) return;
  await addDoc(collection(db, "users", recipientUid, "notifications"), {
    event, title: content[0], message: content[1], taskId, taskTitle,
    companyId, actorUid: actor.uid, read: false, createdAt: serverTimestamp()
  });
}

export function watchNotifications(uid, callback, onError) {
  const q = query(collection(db, "users", uid, "notifications"), orderBy("createdAt", "desc"), limit(50));
  return onSnapshot(q, snap => callback(snap.docs.map(d => ({ id: d.id, ...d.data() }))), onError);
}

export function watchUnreadCount(uid, callback, onError) {
  const q = query(collection(db, "users", uid, "notifications"), where("read", "==", false));
  return onSnapshot(q, snap => callback(snap.size), onError);
}

export async function markNotificationRead(uid, notificationId) {
  await updateDoc(doc(db, "users", uid, "notifications", notificationId), { read: true });
}

export async function markAllNotificationsRead(uid) {
  const q = query(collection(db, "users", uid, "notifications"), where("read", "==", false), limit(50));
  const snap = await getDocs(q);
  const batch = writeBatch(db);
  snap.docs.forEach(item => batch.update(item.ref, { read: true }));
  await batch.commit();
}
