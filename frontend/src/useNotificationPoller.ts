import { useEffect, useRef } from 'react';
import { localizeText } from './i18n';
import { createPollingTask } from './polling-task';
import { browserNotificationsEnabled, coalesceNotificationToasts, freshNotifications, queueApi, type AppNotification } from './queue-api';

// Polls unread notifications every 10 s, shows a toast and, when enabled, a browser notification.
export function useNotificationPoller(ownerId: string | undefined, onToast: (notification: AppNotification) => void): void {
  const toast = useRef(onToast);
  toast.current = onToast;
  useEffect(() => {
    if (!ownerId) return;
    const seen = new Set<string>();
    const task = createPollingTask(signal => queueApi.notifications(signal), async ({ notifications }, signal) => {
      if (!notifications.length) return;
      const fresh = coalesceNotificationToasts(freshNotifications(notifications, seen));
      for (const item of notifications) {
        seen.add(item.id);
        if (seen.size > 5000) seen.delete(seen.values().next().value!);
      }
      for (const item of fresh) toast.current(item);
      if (browserNotificationsEnabled()) {
        for (const item of fresh) {
          try { new Notification(localizeText(item.title), { body: localizeText(item.body), tag: item.id }); } catch { /* unsupported context */ }
        }
      }
      await queueApi.markRead(notifications.map(item => item.id), signal);
    });
    void task.run();
    const timer = window.setInterval(() => void task.run(), 10_000);
    const stop = () => { task.dispose(); window.clearInterval(timer); seen.clear(); };
    window.addEventListener('rdf:unauthorized', stop);
    return () => { window.removeEventListener('rdf:unauthorized', stop); stop(); };
  }, [ownerId]);
}
