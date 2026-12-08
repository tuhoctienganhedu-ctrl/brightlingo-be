import { createReadStream, statSync } from 'fs';
import { Readable } from 'stream';
import {
  extractGoogleDriveFileId,
  extractGoogleDriveFolderId,
  isSafeRemoteHttpUrl,
  resolveDownloadTarget,
} from './order-download.util';

export interface DriveApiFileEntry {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
}

export interface DriveAuth {
  accessToken?: string;
  apiKey?: string;
}

export interface ResourceLinkCheckResult {
  accessible: boolean;
  severity: 'ok' | 'warning' | 'error';
  isFolder?: boolean;
  isRestricted?: boolean;
  warning?: string;
}

export interface DriveFileMetaResult {
  ok: boolean;
  meta?: DriveApiFileEntry;
  status?: number;
  isRestricted?: boolean;
}

export interface DriveFolderListingResult {
  ok: boolean;
  rootName?: string;
  files?: Array<{ entry: DriveApiFileEntry; zipPath: string }>;
  estimatedBytes?: number;
  isRestricted?: boolean;
  tooLarge?: boolean;
  empty?: boolean;
  reason?: string;
}

export interface DriveUploadResult {
  fileId: string;
  name: string;
  url: string;
}

export const MAX_DRIVE_FOLDER_ZIP_BYTES = 150 * 1024 * 1024; // 150MB an toàn cho stream zip trên Render
export const MAX_DRIVE_FOLDER_FILES = 300;
export const MAX_DRIVE_FOLDER_DEPTH = 6;
const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';
const DRIVE_SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';

export const GOOGLE_EXPORT_MAP: Record<string, { mimeType: string; ext: string }> = {
  'application/vnd.google-apps.document': { mimeType: 'application/pdf', ext: '.pdf' },
  'application/vnd.google-apps.presentation': { mimeType: 'application/pdf', ext: '.pdf' },
  'application/vnd.google-apps.spreadsheet': {
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ext: '.xlsx',
  },
};

let cachedOAuthToken: { token: string; expiresAt: number } | null = null;

export function getGoogleDriveApiKey(): string {
  return (process.env.GOOGLE_DRIVE_API_KEY || '').trim();
}

export function isGoogleDriveUploadConfigured(): boolean {
  return Boolean(
    (process.env.GOOGLE_DRIVE_CLIENT_ID || '').trim() &&
      (process.env.GOOGLE_DRIVE_CLIENT_SECRET || '').trim() &&
      (process.env.GOOGLE_DRIVE_REFRESH_TOKEN || '').trim(),
  );
}

export async function getGoogleDriveOAuthAccessToken(): Promise<string | null> {
  if (!isGoogleDriveUploadConfigured()) return null;

  if (cachedOAuthToken && Date.now() < cachedOAuthToken.expiresAt - 60_000) {
    return cachedOAuthToken.token;
  }

  const clientId = (process.env.GOOGLE_DRIVE_CLIENT_ID || '').trim();
  const clientSecret = (process.env.GOOGLE_DRIVE_CLIENT_SECRET || '').trim();
  const refreshToken = (process.env.GOOGLE_DRIVE_REFRESH_TOKEN || '').trim();

  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: refreshToken,
    grant_type: 'refresh_token',
  });

  const res = await fetchWithConnectTimeout(
    'https://oauth2.googleapis.com/token',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    },
    15000,
  );

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Không thể làm mới Google Drive OAuth token (HTTP ${res.status}): ${errText.slice(0, 200)}`);
  }

  const data = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!data.access_token) {
    throw new Error('Google OAuth không trả về access_token.');
  }

  cachedOAuthToken = {
    token: data.access_token,
    expiresAt: Date.now() + Math.max(300, Number(data.expires_in || 3600)) * 1000,
  };
  return cachedOAuthToken.token;
}

export async function getGoogleDriveAuth(): Promise<DriveAuth | null> {
  if (isGoogleDriveUploadConfigured()) {
    try {
      const accessToken = await getGoogleDriveOAuthAccessToken();
      if (accessToken) {
        return { accessToken, apiKey: getGoogleDriveApiKey() || undefined };
      }
    } catch {
      // Fallback sang GOOGLE_DRIVE_API_KEY nếu OAuth tạm lỗi
    }
  }
  const apiKey = getGoogleDriveApiKey();
  return apiKey ? { apiKey } : null;
}

function normalizeDriveAuth(auth: DriveAuth | string): DriveAuth {
  return typeof auth === 'string' ? { apiKey: auth } : auth;
}

function buildDriveRequestHeaders(auth: DriveAuth, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...(extra || {}) };
  if (auth.accessToken) {
    headers.Authorization = `Bearer ${auth.accessToken}`;
  }
  return headers;
}

function appendDriveAuthQuery(url: string, auth: DriveAuth): string {
  if (auth.accessToken || !auth.apiKey) return url;
  const sep = url.includes('?') ? '&' : '?';
  return `${url}${sep}key=${encodeURIComponent(auth.apiKey)}`;
}

export function sanitizeZipSegment(name: string): string {
  const clean = (name || 'file')
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
    .replace(/\.\.+/g, '.')
    .trim();
  return clean || 'file';
}

export async function fetchWithConnectTimeout(
  url: string,
  options: RequestInit = {},
  timeoutMs = 20000,
): Promise<globalThis.Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function buildGoogleDriveApiDownloadUrl(
  fileId: string,
  mimeType: string,
  authInput: DriveAuth | string,
): { url: string; headers: Record<string, string>; exportExt?: string; exportMime?: string } {
  const auth = normalizeDriveAuth(authInput);
  const headers = buildDriveRequestHeaders(auth);
  const exportCfg = GOOGLE_EXPORT_MAP[mimeType];
  if (exportCfg) {
    const base = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/export?mimeType=${encodeURIComponent(exportCfg.mimeType)}`;
    return {
      url: appendDriveAuthQuery(base, auth),
      headers,
      exportExt: exportCfg.ext,
      exportMime: exportCfg.mimeType,
    };
  }
  const base = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true`;
  return {
    url: appendDriveAuthQuery(base, auth),
    headers,
  };
}

export async function fetchGoogleDriveFileMeta(
  fileId: string,
  authInput: DriveAuth | string,
): Promise<DriveFileMetaResult> {
  const auth = normalizeDriveAuth(authInput);
  const url = appendDriveAuthQuery(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,size&supportsAllDrives=true`,
    auth,
  );
  const res = await fetchWithConnectTimeout(
    url,
    { method: 'GET', headers: buildDriveRequestHeaders(auth) },
    15000,
  );
  if (!res.ok) {
    await res.body?.cancel();
    return {
      ok: false,
      status: res.status,
      isRestricted: res.status === 401 || res.status === 403,
    };
  }
  const meta = (await res.json()) as DriveApiFileEntry;
  return { ok: true, meta };
}

async function listDriveFolderChildren(
  folderId: string,
  authInput: DriveAuth | string,
): Promise<DriveApiFileEntry[]> {
  const auth = normalizeDriveAuth(authInput);
  const entries: DriveApiFileEntry[] = [];
  let pageToken: string | undefined;

  do {
    const params = new URLSearchParams({
      q: `'${folderId}' in parents and trashed = false`,
      fields: 'nextPageToken,files(id,name,mimeType,size)',
      pageSize: '1000',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
    });
    if (!auth.accessToken && auth.apiKey) params.set('key', auth.apiKey);
    if (pageToken) params.set('pageToken', pageToken);

    const res = await fetchWithConnectTimeout(
      `https://www.googleapis.com/drive/v3/files?${params.toString()}`,
      { method: 'GET', headers: buildDriveRequestHeaders(auth) },
      20000,
    );
    if (!res.ok) {
      await res.body?.cancel();
      const err: Error & { status?: number } = new Error(`Drive list failed (${res.status})`);
      err.status = res.status;
      throw err;
    }
    const data = (await res.json()) as {
      nextPageToken?: string;
      files?: DriveApiFileEntry[];
    };
    if (Array.isArray(data.files)) {
      entries.push(...data.files);
    }
    pageToken = data.nextPageToken;
  } while (pageToken);

  return entries;
}

export async function listGoogleDriveFolderFiles(
  rootFolderId: string,
  authInput: DriveAuth | string,
): Promise<DriveFolderListingResult> {
  const auth = normalizeDriveAuth(authInput);
  try {
    const rootMetaResult = await fetchGoogleDriveFileMeta(rootFolderId, auth);
    if (!rootMetaResult.ok || !rootMetaResult.meta) {
      return {
        ok: false,
        isRestricted: rootMetaResult.isRestricted,
        reason: rootMetaResult.isRestricted
          ? '⚠️ Cảnh báo: Thư mục Google Drive này đang bị khóa quyền xem ("Bị hạn chế"). Khách thanh toán xong sẽ KHÔNG mở/tải được! Vui lòng bật "Bất kỳ ai có đường liên kết – Người xem".'
          : `⚠️ Cảnh báo: Không đọc được thư mục Google Drive (HTTP ${rootMetaResult.status}). Vui lòng kiểm tra lại đường dẫn.`,
      };
    }

    const rootName = sanitizeZipSegment(rootMetaResult.meta.name || 'tai-lieu-engnest');
    const visitedFolders = new Set<string>([rootFolderId]);
    const queue: Array<{ folderId: string; pathPrefix: string; depth: number }> = [
      { folderId: rootFolderId, pathPrefix: rootName, depth: 0 },
    ];
    const files: Array<{ entry: DriveApiFileEntry; zipPath: string }> = [];
    let estimatedBytes = 0;

    while (queue.length > 0) {
      const current = queue.shift()!;
      const children = await listDriveFolderChildren(current.folderId, auth);

      for (const item of children) {
        if (item.mimeType === DRIVE_SHORTCUT_MIME) continue;

        if (item.mimeType === DRIVE_FOLDER_MIME) {
          if (current.depth + 1 <= MAX_DRIVE_FOLDER_DEPTH && !visitedFolders.has(item.id)) {
            visitedFolders.add(item.id);
            queue.push({
              folderId: item.id,
              pathPrefix: `${current.pathPrefix}/${sanitizeZipSegment(item.name)}`,
              depth: current.depth + 1,
            });
          }
          continue;
        }

        if (item.mimeType.startsWith('application/vnd.google-apps.') && !GOOGLE_EXPORT_MAP[item.mimeType]) {
          continue;
        }

        const exportCfg = GOOGLE_EXPORT_MAP[item.mimeType];
        const safeName = sanitizeZipSegment(item.name);
        const finalName =
          exportCfg && !safeName.toLowerCase().endsWith(exportCfg.ext)
            ? `${safeName}${exportCfg.ext}`
            : safeName;

        files.push({
          entry: item,
          zipPath: `${current.pathPrefix}/${finalName}`,
        });

        if (files.length > MAX_DRIVE_FOLDER_FILES) {
          return {
            ok: false,
            tooLarge: true,
            reason: `⚠️ Lưu ý: Thư mục có hơn ${MAX_DRIVE_FOLDER_FILES} tệp nên khi khách bấm tải sẽ mở sang trang thư mục Google Drive (không tự nén .zip).`,
          };
        }

        estimatedBytes += Number(item.size || 0);
        if (estimatedBytes > MAX_DRIVE_FOLDER_ZIP_BYTES) {
          return {
            ok: false,
            tooLarge: true,
            reason:
              '⚠️ Lưu ý: Thư mục Google Drive nặng hơn 150MB nên khi khách bấm tải sẽ mở sang trang Google Drive để xem/tải từng file (không tự nén .zip).',
          };
        }
      }
    }

    if (files.length === 0) {
      return {
        ok: false,
        empty: true,
        reason: '⚠️ Cảnh báo: Thư mục Google Drive này đang trống (không có tệp nào tải được).',
      };
    }

    return { ok: true, rootName, files, estimatedBytes };
  } catch (err: any) {
    const status = err?.status;
    if (status === 401 || status === 403) {
      return {
        ok: false,
        isRestricted: true,
        reason:
          '⚠️ Cảnh báo: Thư mục Google Drive này đang bị khóa quyền ("Bị hạn chế"). Khách thanh toán xong sẽ KHÔNG mở/tải được!',
      };
    }
    return {
      ok: false,
      reason: '⚠️ Cảnh báo: Không thể kiểm tra danh sách tệp trong thư mục Google Drive này.',
    };
  }
}

/**
 * Upload thẳng tệp từ ổ đĩa tạm lên Google Drive bằng OAuth2 Resumable Upload (stream từ đĩa, không ăn RAM, không lưu R2).
 * Tự bật quyền anyone-reader để khách vừa tải thẳng qua API vừa mở xem trực tiếp trên Google Drive khi cần.
 */
export async function uploadFileStreamToGoogleDrive(params: {
  filePath: string;
  fileName: string;
  mimeType: string;
  fileSize?: number;
  folderId?: string;
}): Promise<DriveUploadResult> {
  const accessToken = await getGoogleDriveOAuthAccessToken();
  if (!accessToken) {
    throw new Error(
      'Chưa cấu hình Google Drive Upload (GOOGLE_DRIVE_CLIENT_ID, GOOGLE_DRIVE_CLIENT_SECRET, GOOGLE_DRIVE_REFRESH_TOKEN).',
    );
  }

  const size = params.fileSize ?? statSync(params.filePath).size;
  const contentType = params.mimeType || 'application/octet-stream';
  const targetFolderId = (params.folderId || process.env.GOOGLE_DRIVE_UPLOAD_FOLDER_ID || '').trim();

  const metadata: Record<string, unknown> = {
    name: params.fileName,
    mimeType: contentType,
  };
  if (targetFolderId) {
    metadata.parents = [targetFolderId];
  }

  // Bước 1: Khởi tạo phiên Resumable Upload trên Google Drive
  const initRes = await fetchWithConnectTimeout(
    'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true&fields=id,name,webViewLink',
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': contentType,
        'X-Upload-Content-Length': String(size),
      },
      body: JSON.stringify(metadata),
    },
    20000,
  );

  if (!initRes.ok) {
    const errText = await initRes.text().catch(() => '');
    throw new Error(`Không thể khởi tạo upload Google Drive (HTTP ${initRes.status}): ${errText.slice(0, 200)}`);
  }

  const uploadUrl = initRes.headers.get('location');
  await initRes.body?.cancel();
  if (!uploadUrl) {
    throw new Error('Google Drive không trả về URL upload phiên làm việc.');
  }

  // Bước 2: Stream thẳng file từ ổ đĩa tạm lên Google Drive (không đọc cả file vào RAM)
  const webBody = Readable.toWeb(createReadStream(params.filePath)) as unknown as BodyInit;
  const uploadRes = await fetch(uploadUrl, {
    method: 'PUT',
    headers: {
      'Content-Type': contentType,
      'Content-Length': String(size),
    },
    body: webBody,
    // @ts-expect-error Node fetch requires duplex: 'half' when streaming request bodies
    duplex: 'half',
  });

  if (!uploadRes.ok) {
    const errText = await uploadRes.text().catch(() => '');
    throw new Error(`Tải tệp lên Google Drive thất bại (HTTP ${uploadRes.status}): ${errText.slice(0, 200)}`);
  }

  const created = (await uploadRes.json()) as { id?: string; name?: string; webViewLink?: string };
  if (!created.id) {
    throw new Error('Google Drive không trả về file ID sau khi upload.');
  }

  // Bước 3: Bật quyền "Bất kỳ ai có đường liên kết – Người xem" để khách nhận email luôn xem & tải được
  const permRes = await fetchWithConnectTimeout(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(created.id)}/permissions?supportsAllDrives=true`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json; charset=UTF-8',
      },
      body: JSON.stringify({
        role: 'reader',
        type: 'anyone',
      }),
    },
    15000,
  );
  await permRes.body?.cancel();

  return {
    fileId: created.id,
    name: created.name || params.fileName,
    url: `https://drive.google.com/file/d/${created.id}/view`,
  };
}

async function isGoogleUrlRedirectingToLogin(rawUrl: string): Promise<boolean> {
  if (!isSafeRemoteHttpUrl(rawUrl)) return false;
  try {
    const res = await fetchWithConnectTimeout(rawUrl, { method: 'GET', redirect: 'manual' }, 10000);
    const location = res.headers.get('location') || '';
    await res.body?.cancel();
    if (res.status === 401 || res.status === 403) return true;
    return res.status >= 300 && res.status < 400 && location.includes('accounts.google.com');
  } catch {
    return false;
  }
}

/**
 * Kiểm tra quyền truy cập/tải của link tài liệu (chỉ đọc, KHÔNG lưu tài liệu lên Cloudflare R2).
 */
export async function checkResourceLinkAccess(rawUrl: string): Promise<ResourceLinkCheckResult> {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed || trimmed.startsWith('/uploads/')) {
    return { accessible: true, severity: 'ok' };
  }

  if (!isSafeRemoteHttpUrl(trimmed)) {
    return {
      accessible: false,
      severity: 'error',
      warning: '⚠️ Cảnh báo: Đường dẫn không hợp lệ hoặc thuộc mạng nội bộ, khách thanh toán xong sẽ KHÔNG tải được.',
    };
  }

  const driveAuth = await getGoogleDriveAuth();
  const folderId = extractGoogleDriveFolderId(trimmed);
  if (folderId) {
    const loginBlocked = await isGoogleUrlRedirectingToLogin(trimmed);
    if (loginBlocked) {
      return {
        accessible: false,
        isFolder: true,
        isRestricted: true,
        severity: 'error',
        warning:
          '⚠️ Cảnh báo: Thư mục Google Drive này đang bị khóa quyền xem ("Bị hạn chế"). Khách thanh toán xong sẽ KHÔNG mở/tải được! Vui lòng bật "Bất kỳ ai có đường liên kết – Người xem".',
      };
    }

    if (!driveAuth) {
      return {
        accessible: true,
        isFolder: true,
        severity: 'warning',
        warning:
          '⚠️ Lưu ý: Chưa cấu hình GOOGLE_DRIVE_API_KEY trên máy chủ nên link thư mục sẽ mở trang Google Drive để khách xem/tải từng file (không tự nén .zip tải thẳng về máy).',
      };
    }

    const listing = await listGoogleDriveFolderFiles(folderId, driveAuth);
    if (!listing.ok) {
      return {
        accessible: !listing.isRestricted && !listing.empty,
        isFolder: true,
        isRestricted: listing.isRestricted,
        severity: listing.isRestricted || listing.empty ? 'error' : 'warning',
        warning: listing.reason,
      };
    }

    return { accessible: true, isFolder: true, severity: 'ok' };
  }

  const fileId = extractGoogleDriveFileId(trimmed);
  if (fileId) {
    if (driveAuth) {
      try {
        const metaRes = await fetchGoogleDriveFileMeta(fileId, driveAuth);
        if (!metaRes.ok || !metaRes.meta) {
          return {
            accessible: false,
            isRestricted: metaRes.isRestricted,
            severity: 'error',
            warning: metaRes.isRestricted
              ? '⚠️ Cảnh báo: Link Google Drive này đang bị khóa quyền xem/tải ("Bị hạn chế"). Khách thanh toán xong sẽ KHÔNG tải được! Vui lòng bật "Bất kỳ ai có đường liên kết – Người xem".'
              : `⚠️ Cảnh báo: Không tìm thấy tệp trên Google Drive (HTTP ${metaRes.status}). Khách thanh toán xong sẽ KHÔNG tải được!`,
          };
        }

        // Kiểm tra nhanh quyền tải xuống (phát hiện trường hợp chủ file tắt quyền "Người xem có thể tải xuống")
        const dlTarget = buildGoogleDriveApiDownloadUrl(fileId, metaRes.meta.mimeType, driveAuth);
        const probeRes = await fetchWithConnectTimeout(
          dlTarget.url,
          {
            method: 'GET',
            headers: dlTarget.exportExt ? dlTarget.headers : { ...dlTarget.headers, Range: 'bytes=0-0' },
          },
          15000,
        );
        await probeRes.body?.cancel();
        if (probeRes.status === 401 || probeRes.status === 403) {
          return {
            accessible: false,
            isRestricted: true,
            severity: 'error',
            warning:
              '⚠️ Cảnh báo: Tệp Google Drive này đang tắt quyền tải xuống của người xem. Khách thanh toán xong sẽ KHÔNG tải được! Hãy bật quyền tải xuống trong phần Cài đặt chia sẻ của file.',
          };
        }
        return { accessible: true, severity: 'ok' };
      } catch {
        // Fall through to direct URL check
      }
    }

    const target = resolveDownloadTarget(trimmed);
    const probeUrl = target.kind === 'remote' ? target.fetchUrl : trimmed;
    const loginBlocked = await isGoogleUrlRedirectingToLogin(probeUrl);
    if (loginBlocked) {
      return {
        accessible: false,
        isRestricted: true,
        severity: 'error',
        warning:
          '⚠️ Cảnh báo: Link Google Drive này đang bị khóa quyền xem/tải ("Bị hạn chế"). Khách thanh toán xong sẽ KHÔNG tải được! Vui lòng bật "Bất kỳ ai có đường liên kết – Người xem".',
      };
    }
    return { accessible: true, severity: 'ok' };
  }

  // Link bên ngoài khác (ví dụ link PDF/ZIP trực tiếp)
  try {
    let probeRes = await fetchWithConnectTimeout(trimmed, { method: 'HEAD', redirect: 'follow' }, 12000);
    await probeRes.body?.cancel();
    if (probeRes.status === 405 || probeRes.status === 501) {
      probeRes = await fetchWithConnectTimeout(
        trimmed,
        { method: 'GET', headers: { Range: 'bytes=0-0' }, redirect: 'follow' },
        12000,
      );
      await probeRes.body?.cancel();
    }
    if (!probeRes.ok && probeRes.status !== 206) {
      const isRestricted = probeRes.status === 401 || probeRes.status === 403;
      return {
        accessible: false,
        isRestricted,
        severity: 'error',
        warning: isRestricted
          ? `⚠️ Cảnh báo: Link tài liệu này đang bị chặn quyền truy cập (HTTP ${probeRes.status}). Khách thanh toán xong sẽ KHÔNG tải được!`
          : `⚠️ Cảnh báo: Không tìm thấy hoặc không truy cập được tệp từ đường dẫn này (HTTP ${probeRes.status}). Khách thanh toán xong sẽ KHÔNG tải được!`,
      };
    }
    return { accessible: true, severity: 'ok' };
  } catch {
    return {
      accessible: false,
      severity: 'error',
      warning:
        '⚠️ Cảnh báo: Không thể kết nối tới đường dẫn tài liệu này. Vui lòng kiểm tra lại link trước khi bán.',
    };
  }
}
