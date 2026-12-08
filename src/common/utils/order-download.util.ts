const CONTENT_TYPE_EXT_MAP: Record<string, string> = {
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'application/x-zip-compressed': '.zip',
  'application/x-rar-compressed': '.rar',
  'application/epub+zip': '.epub',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'audio/mpeg': '.mp3',
  'video/mp4': '.mp4',
};

const STALE_LEGACY_BACKEND_URL = /^https?:\/\/brightlingo-be\.onrender\.com$/i;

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
 * Tạo tên file an toàn cho header Content-Disposition.
 */
export function buildAttachmentFilename(
  courseSlug?: string,
  urlStr?: string,
  contentType?: string | null,
  upstreamDisposition?: string | null,
): string {
  const dispositionExt = (() => {
    if (!upstreamDisposition) return null;
    const match = upstreamDisposition.match(/filename\*?=(?:UTF-8'')?"?[^";\r\n]+(\.[a-zA-Z0-9]{1,8})"?/i);
    return match ? match[1].toLowerCase() : null;
  })();

  const cleanUrlExt = (() => {
    try {
      const p = urlStr?.startsWith('/') ? urlStr : new URL(urlStr || '').pathname;
      const m = p.match(/(\.[a-zA-Z0-9]{1,8})$/);
      return m ? m[1].toLowerCase() : null;
    } catch {
      return null;
    }
  })();

  const mime = (contentType || '').split(';')[0].trim().toLowerCase();
  const ext = dispositionExt || cleanUrlExt || CONTENT_TYPE_EXT_MAP[mime] || '.pdf';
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
