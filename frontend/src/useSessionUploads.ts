import { useEffect, useRef, useState, type DragEvent } from 'react';
import { api, sessionTransferError, type DeviceSession, type User } from './api';
import { t } from './i18n';
import { useNotifications } from './notifications';
import { can } from './permissions';

export function useSessionUploads(sessionId: string, session: DeviceSession | null, user: User, shared: boolean) {
  const { notify } = useNotifications();
  const allowed = session?.id === sessionId && session.status === 'running' && !shared && can(user, 'sessions.files');
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState<string[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dragDepthRef = useRef(0);
  const scope = useRef({ active: false, sessionId, userId: user.id });
  const resetDrag = () => { dragDepthRef.current = 0; setDragging(false); };
  useEffect(() => {
    const current = { active: allowed, sessionId, userId: user.id };
    scope.current = current;
    resetDrag();
    setUploading([]);
    return () => { current.active = false; };
  }, [sessionId, user.id, allowed]);

  const uploadFiles = async (files: FileList | File[]) => {
    const current = scope.current;
    if (!allowed || !current.active || current.sessionId !== sessionId || current.userId !== user.id) return;
    const selected = Array.from(files);
    if (!selected.length) return;
    resetDrag();
    const accepted = selected.filter(file => {
      if (Number.isSafeInteger(file.size) && file.size > 0) return true;
      notify({ kind: 'error', title: t(file.size === 0 ? 'ui.f4d7c310e609' : 'ui.0244ca56afe2'),
        message: t('ui.f97cf7f88906', { p0: file.name, p1: sessionId.slice(0, 8) }), key: `upload-size:${sessionId}:${file.name}` });
      return false;
    });
    setUploading(items => [...items, ...accepted.map(file => file.name)]);
    for (const file of accepted) {
      if (!current.active) break;
      notify({ kind: 'info', pending: true, title: t('ui.4b0aa1987966'), message: t('ui.f97cf7f88906', { p0: file.name, p1: sessionId.slice(0, 8) }), key: `upload:${sessionId}:${file.name}` });
      try {
        await api.uploadFile(sessionId, file);
        // Finish the original session's global notice even if its view was closed.
        notify({ kind: 'success', title: /\.(apk|apks)$/i.test(file.name) ? t('ui.014571e5fcf7') : t('ui.f9a949a75427'), message: t('ui.f97cf7f88906', { p0: file.name, p1: sessionId.slice(0, 8) }), key: `upload:${sessionId}:${file.name}` });
      } catch (error) {
        // Keep short local client diagnostics separate from HTTP errors and URLs.
        const details = error instanceof Error && error.constructor === Error && /^[\w -]{1,80}$/.test(error.message)
          ? error.message : undefined;
        notify({ kind: 'error', title: details ? t('ui.3b45c5594b30') : sessionTransferError(error),
          message: t('ui.f97cf7f88906', { p0: file.name, p1: sessionId.slice(0, 8) }), details,
          key: `upload:${sessionId}:${file.name}` });
      } finally {
        if (current.active) setUploading(items => items.filter(name => name !== file.name));
      }
    }
  };
  const isFileDrag = (event: DragEvent) =>
    Array.from(event.dataTransfer.types).includes('Files') || event.dataTransfer.files.length > 0;
  const dragEnter = (event: DragEvent<HTMLDivElement>) => {
    if (!allowed || !isFileDrag(event)) return;
    event.preventDefault();
    dragDepthRef.current += 1;
    setDragging(true);
  };
  const dragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!allowed || !isFileDrag(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  };
  const dragLeave = (event: DragEvent<HTMLDivElement>) => {
    if (!dragDepthRef.current) return;
    event.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragging(false);
  };
  const dropFiles = (event: DragEvent<HTMLDivElement>) => {
    if (!allowed || !isFileDrag(event)) return;
    event.preventDefault();
    resetDrag();
    void uploadFiles(event.dataTransfer.files);
  };
  const chooseDeviceFiles = (apkOnly = false) => {
    const input = fileInputRef.current;
    if (!allowed || !input) return;
    input.accept = apkOnly ? '.apk,.apks' : '';
    input.click();
  };
  return { dragging, uploading, fileInputRef, uploadFiles, chooseDeviceFiles, dragEnter, dragOver, dragLeave, dropFiles, resetDrag };
}
