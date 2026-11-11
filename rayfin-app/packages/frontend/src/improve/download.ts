import { safeFilename } from '@/improve-data';

/** Hands a file that the server sent as base64 to the browser's download. */
export function downloadBase64(content: string, filename: string, type: string, fallbackName = 'download.zip'): void {
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    const binary = atob(content);
    bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  } catch {
    throw new Error('The file the server sent could not be read. Try again.');
  }
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const link = document.createElement('a');
  link.href = url;
  link.download = safeFilename(filename, fallbackName);
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL?.(url), 30_000);
}
