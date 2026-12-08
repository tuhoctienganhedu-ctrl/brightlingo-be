import {
  extractGoogleDriveFileId,
  extractGoogleDriveFolderId,
  extractGoogleDriveResourceKey,
  isSafeRemoteHttpUrl,
  resolveDownloadTarget,
} from './order-download.util';

export interface DriveApiFileEntry {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  resourceKey?: string;
}

export interface ResourceLinkCheckResult {
  accessible: boolean;
  severity: 'ok' | 'warning' | 'error';
  isFolder?: boolean;
  isRestricted?: boolean;
  warning?: string;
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

export function getGoogleDriveApiKey(): string {
  return (process.env.GOOGLE_DRIVE_API_KEY || '').trim();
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
  driveApiKey: string,
): { url: string; exportExt?: string; exportMime?: string } {
  const exportCfg = GOOGLE_EXPORT_MAP[mimeType];
  if (exportCfg) {
    return {
      url: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/export?mimeType=${encodeURIComponent(exportCfg.mimeType)}&key=${encodeURIComponent(driveApiKey)}`,
      exportExt: exportCfg.ext,
      exportMime: exportCfg.mimeType,
    };
  }
  return {
    url: `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true&key=${encodeURIComponent(driveApiKey)}`,
  };
}

export interface DriveFileMetaResult {
  ok: boolean;
  meta?: DriveApiFileEntry;
  status?: number;
  isRestricted?: boolean;
}

export function buildGoogleDriveResourceKeyHeader(
  id: string,
  resourceKey?: string | null,
): Record<string, string> {
  if (!resourceKey) return {};
  return { 'X-Goog-Drive-Resource-Keys': `${id}/${resourceKey}` };
}

export async function fetchGoogleDriveFileMeta(
  fileId: string,
  driveApiKey: string,
  resourceKey?: string | null,
): Promise<DriveFileMetaResult> {
  const res = await fetchWithConnectTimeout(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,size,resourceKey&supportsAllDrives=true&key=${encodeURIComponent(driveApiKey)}`,
    { method: 'GET', headers: buildGoogleDriveResourceKeyHeader(fileId, resourceKey) },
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
  driveApiKey: string,
  resourceKey?: string | null,
): Promise<DriveApiFileEntry[]> {
  const entries: DriveApiFileEntry[] = [];
  let pageToken: string | undefined;

  do {
    const params = new URLSearchParams({
      q: `'${folderId}' in parents and trashed = false`,
      fields: 'nextPageToken,files(id,name,mimeType,size,resourceKey)',
      pageSize: '1000',
      supportsAllDrives: 'true',
      includeItemsFromAllDrives: 'true',
      key: driveApiKey,
    });
    if (pageToken) params.set('pageToken', pageToken);

    const res = await fetchWithConnectTimeout(
      `https://www.googleapis.com/drive/v3/files?${params.toString()}`,
      { method: 'GET', headers: buildGoogleDriveResourceKeyHeader(folderId, resourceKey) },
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

export async function listGoogleDriveFolderFiles(
  rootFolderId: string,
  driveApiKey: string,
  rootResourceKey?: string | null,
): Promise<DriveFolderListingResult> {
  try {
    const rootMetaResult = await fetchGoogleDriveFileMeta(rootFolderId, driveApiKey, rootResourceKey);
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
    const usedZipPaths = new Set<string>();
    const queue: Array<{ folderId: string; resourceKey?: string | null; pathPrefix: string; depth: number }> = [
      { folderId: rootFolderId, resourceKey: rootResourceKey || rootMetaResult.meta.resourceKey, pathPrefix: rootName, depth: 0 },
    ];
    const files: Array<{ entry: DriveApiFileEntry; zipPath: string }> = [];
    let estimatedBytes = 0;

    while (queue.length > 0) {
      const current = queue.shift()!;
      const children = await listDriveFolderChildren(current.folderId, driveApiKey, current.resourceKey);

      for (const item of children) {
        if (item.mimeType === DRIVE_SHORTCUT_MIME) continue;

        if (item.mimeType === DRIVE_FOLDER_MIME) {
          if (current.depth + 1 <= MAX_DRIVE_FOLDER_DEPTH && !visitedFolders.has(item.id)) {
            visitedFolders.add(item.id);
            queue.push({
              folderId: item.id,
              resourceKey: item.resourceKey,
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

        // Tránh trùng đường dẫn trong file .zip (Google Drive cho phép 2 file cùng tên trong 1 thư mục)
        let candidateZipPath = `${current.pathPrefix}/${finalName}`;
        let dupIndex = 2;
        while (usedZipPaths.has(candidateZipPath.toLowerCase())) {
          const dotIdx = finalName.lastIndexOf('.');
          const uniqueName =
            dotIdx > 0
              ? `${finalName.slice(0, dotIdx)} (${dupIndex})${finalName.slice(dotIdx)}`
              : `${finalName} (${dupIndex})`;
          candidateZipPath = `${current.pathPrefix}/${uniqueName}`;
          dupIndex++;
        }
        usedZipPaths.add(candidateZipPath.toLowerCase());

        files.push({
          entry: item,
          zipPath: candidateZipPath,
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
 * Kiểm tra quyền truy cập/tải của link tài liệu (chỉ đọc, KHÔNG lưu tài liệu lên R2).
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

  const driveApiKey = getGoogleDriveApiKey();
  const resourceKey = extractGoogleDriveResourceKey(trimmed);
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

    if (!driveApiKey) {
      return {
        accessible: true,
        isFolder: true,
        severity: 'warning',
        warning:
          '⚠️ Lưu ý: Chưa cấu hình GOOGLE_DRIVE_API_KEY trên máy chủ nên link thư mục sẽ mở trang Google Drive để khách xem/tải từng file (không tự nén .zip tải thẳng về máy).',
      };
    }

    const listing = await listGoogleDriveFolderFiles(folderId, driveApiKey, resourceKey);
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
    if (driveApiKey) {
      try {
        const metaRes = await fetchGoogleDriveFileMeta(fileId, driveApiKey, resourceKey);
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
        const dlTarget = buildGoogleDriveApiDownloadUrl(fileId, metaRes.meta.mimeType, driveApiKey);
        const rkHeaders = buildGoogleDriveResourceKeyHeader(fileId, resourceKey || metaRes.meta.resourceKey);
        const probeRes = await fetchWithConnectTimeout(
          dlTarget.url,
          {
            method: 'GET',
            headers: dlTarget.exportExt ? rkHeaders : { ...rkHeaders, Range: 'bytes=0-0' },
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
