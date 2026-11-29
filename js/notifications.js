import { auth } from "./firebase.js";

// Email delivery must not block the task action itself.
export async function sendTaskNotification(taskId, event) {
  const user = auth.currentUser;
  if (!user) return { success: false, skipped: true };
  try {
    const token = await user.getIdToken();
    const response = await fetch("/api/send-task-notification", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ taskId, event })
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || "Notification could not be sent.");
    return result;
  } catch (error) {
    console.warn("Task Vault notification:", error.message || error);
    return { success: false, error: error.message || "Notification failed." };
  }
}