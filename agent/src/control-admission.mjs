// Only admission is serialized. A failed operation must not poison later requests.
export function serializeAdmission(control, work) {
  const operation = control.startQueue.then(work);
  control.startQueue = operation.catch(() => {});
  return operation;
}
