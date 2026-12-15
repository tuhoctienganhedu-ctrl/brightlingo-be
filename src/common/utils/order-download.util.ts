export const ALLOWED_DOCUMENT_EXTS = new Set([
  '.pdf',
  '.zip',
  '.rar',
  '.epub',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.ppt',
  '.pptx',
  '.mp3',
  '.m4a',
  '.mp4',
]);

const CONTENT_TYPE_EXT_MAP: Record<string, string> = {
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/x-zip-compressed': '.zip',
  'application/x-rar-compressed': '.rar',
  'application/epub+zip': '.epub',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-powerpoint': '.ppt',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'video/mp4': '.mp4',
};

const STALE_LEGACY_BACKEND_URL = /^https?:\/\/brightlingo-be\.onrender\.com$/i;
const STALE_LEGACY_FRONTEND_URL =
  /^https?:\/\/(?:www\.)?(?:engnest\.vn|brightlingo-fe(?:-[a-z0-9-]+)?\.vercel\.app|tuhoctienganh-edu\.vercel\.app)$/i;
const DEFAULT_PROD_FRONTEND_URL = 'https://www.tienganhtainha.com';

/**
 * Chuẩn hóa URL công khai của Backend API (hỗ trợ Local, Render và custom domain).
 * Tự bỏ qua URL dịch vụ Render cũ (brightlingo-be.onrender.com) nếu env cũ còn sót lại.
 */
export function resolveBackendPublicUrl(configuredUrl?: string): string {
  const candidates = [
    process.env.PUBLIC_URL,
    process.env.BACKEND_URL,
    process.env.RENDER_EXTERNAL_URL,
    configuredUrl,
  ];

  for (const raw of candidates) {
    const clean = (raw || '').trim().replace(/\/+$/, '');
    if (
      clean &&
      !clean.includes('localhost') &&
      !clean.includes('127.0.0.1') &&
      !STALE_LEGACY_BACKEND_URL.test(clean)
    ) {
      return clean;
    }
  }

  if (process.env.NODE_ENV === 'production') {
    return 'https://brightlingo-be-43sz.onrender.com';
  }
  const localRaw = (process.env.PUBLIC_URL || process.env.BACKEND_URL || configuredUrl || '')
    .trim()
    .replace(/\/+$/, '');
  return localRaw || 'http://localhost:4000';
}

/**
 * Tạo URL tải trực tiếp qua endpoint Backend dựa trên orderId bí mật (chuẩn N-01 BA).
 */
export function buildOrderDownloadUrl(orderId: string, configuredUrl?: string): string {
  const baseUrl = resolveBackendPublicUrl(configuredUrl);
  return `${baseUrl}/api/orders/${encodeURIComponent(orderId)}/download`;
}

/**
 * Chuẩn hóa URL công khai của Frontend (hỗ trợ Local, Vercel production và custom domain).
 * Tự bỏ qua localhost/URL Vercel cũ ở production để đảm bảo link email luôn mở đúng trang nhận tài liệu.
 */
export function resolveFrontendPublicUrl(configuredUrl?: string): string {
  const candidates = [process.env.FRONTEND_URL, configuredUrl];

  for (const raw of candidates) {
    const clean = (raw || '').trim().replace(/\/+$/, '');
    if (
      clean &&
      !clean.includes('localhost') &&
      !clean.includes('127.0.0.1') &&
      !STALE_LEGACY_FRONTEND_URL.test(clean)
    ) {
      return clean;
    }
  }

  if (process.env.NODE_ENV === 'production') {
    return DEFAULT_PROD_FRONTEND_URL;
  }

  const localRaw = (process.env.FRONTEND_URL || configuredUrl || '').trim().replace(/\/+$/, '');
  return localRaw || 'http://localhost:3000';
}

/**
 * Tạo URL trang nhận tài liệu trên Frontend (/tai-lieu/:orderId) dùng trong Email.
 * Giúp email sạch khỏi domain onrender.com và hiển thị màn hình chờ EngNest mượt khi Render đang sleep.
 */
export function buildOrderDeliveryPageUrl(orderId: string, configuredFrontendUrl?: string): string {
  const baseUrl = resolveFrontendPublicUrl(configuredFrontendUrl);
  return `${baseUrl}/tai-lieu/${encodeURIComponent(orderId)}`;
}

/**
 * Kiểm tra URL ngoài hợp lệ, chặn các địa chỉ mạng nội bộ để tránh SSRF.
 */
export function isSafeRemoteHttpUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password) return false;
    const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
      return false;
    }
    if (
      /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      host === '::1' ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('fe80:')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export type DownloadTarget =
  | { kind: 'local'; relativePath: string }
  | { kind: 'redirect'; url: string }
  | { kind: 'remote'; fetchUrl: string; fallbackUrl: string };

/**
 * Phân loại nguồn tài liệu (Google Drive folder mở trực tiếp, file R2/Drive/local ép tải xuống).
 */
export function resolveDownloadTarget(rawLink: string): DownloadTarget {
  const trimmed = rawLink.trim();
  if (trimmed.startsWith('/uploads/')) {
    return { kind: 'local', relativePath: trimmed };
  }

  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (host === 'drive.google.com' || host.endsWith('.drive.google.com')) {
      if (parsed.pathname.includes('/folders/') || parsed.pathname.includes('/folderview')) {
        return { kind: 'redirect', url: trimmed };
      }
      const fileId = parsed.pathname.match(/\/file\/d\/([a-zA-Z0-9_-]+)/)?.[1] || parsed.searchParams.get('id');
      if (fileId) {
        return {
          kind: 'remote',
          fetchUrl: `https://drive.google.com/uc?export=download&id=${encodeURIComponent(fileId)}`,
          fallbackUrl: trimmed,
        };
      }
      return { kind: 'redirect', url: trimmed };
    }
  } catch {
    return { kind: 'redirect', url: trimmed };
  }

  return { kind: 'remote', fetchUrl: trimmed, fallbackUrl: trimmed };
}

/**
 * Trích xuất Folder ID từ URL thư mục Google Drive.
 */
export function extractGoogleDriveFolderId(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    if (host !== 'drive.google.com' && !host.endsWith('.drive.google.com')) {
      return null;
    }
    const folderMatch = parsed.pathname.match(/\/folders\/([a-zA-Z0-9_-]+)/);
    if (folderMatch?.[1]) return folderMatch[1];
    if (parsed.pathname.includes('/folderview')) {
      return parsed.searchParams.get('id');
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Trích xuất File ID từ URL file đơn trên Google Drive hoặc Google Docs / Sheets / Slides.
 */
export function extractGoogleDriveFileId(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    if (host === 'docs.google.com') {
      return (
        parsed.pathname.match(/\/(?:document|spreadsheets|presentation|file)\/d\/([a-zA-Z0-9_-]+)/)?.[1] ||
        null
      );
    }
    if (host !== 'drive.google.com' && !host.endsWith('.drive.google.com')) {
      return null;
    }
    if (parsed.pathname.includes('/folders/') || parsed.pathname.includes('/folderview')) {
      return null;
    }
    return parsed.pathname.match(/\/file\/d\/([a-zA-Z0-9_-]+)/)?.[1] || parsed.searchParams.get('id');
  } catch {
    return null;
  }
}

/**
 * Trích xuất resourcekey (nếu có) trên các link Google Drive chia sẻ kiểu cũ (pre-2021).
 */
export function extractGoogleDriveResourceKey(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    const rk = parsed.searchParams.get('resourcekey') || parsed.searchParams.get('resourceKey');
    return rk && /^[a-zA-Z0-9_-]+$/.test(rk) ? rk : null;
  } catch {
    return null;
  }
}

/**
 * Xác định đuôi mở rộng tệp tài liệu từ Content-Disposition, URL và Content-Type.
 */
export function resolveDocumentExtension(
  urlStr?: string,
  contentType?: string | null,
  upstreamDisposition?: string | null,
): string | null {
  if (upstreamDisposition) {
    const match = upstreamDisposition.match(/filename\*?=(?:UTF-8'')?"?[^";\r\n]+(\.[a-zA-Z0-9]{1,8})"?/i);
    if (match) return match[1].toLowerCase();
  }

  if (urlStr) {
    let candidatePath = urlStr.trim();
    if (/^https?:\/\//i.test(candidatePath)) {
      try {
        candidatePath = new URL(candidatePath).pathname;
      } catch {
        // Giữ nguyên chuỗi nếu không parse được URL
      }
    }
    const lastSegment = candidatePath.split('/').pop() || candidatePath;
    const m = lastSegment.match(/(\.[a-zA-Z0-9]{1,8})$/);
    if (m) return m[1].toLowerCase();
  }

  const mime = (contentType || '').split(';')[0].trim().toLowerCase();
  return CONTENT_TYPE_EXT_MAP[mime] || null;
}

/**
 * Tạo tên file an toàn cho header Content-Disposition.
 */
export function buildAttachmentFilename(
  courseSlug?: string,
  urlStr?: string,
  contentType?: string | null,
  upstreamDisposition?: string | null,
): string {
  const ext = resolveDocumentExtension(urlStr, contentType, upstreamDisposition) || '.pdf';
  const rawBase = courseSlug?.trim() || 'engnest-tai-lieu';
  const safeBase =
    rawBase
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-zA-Z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || 'engnest-tai-lieu';

  return `${safeBase}${ext}`;
}
