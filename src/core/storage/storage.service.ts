import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'crypto';
import JSZip from 'jszip';
import {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
} from '@aws-sdk/client-s3';
import {
  ALLOWED_DOCUMENT_EXTS,
  extractGoogleDriveFileId,
  extractGoogleDriveFolderId,
  isSafeRemoteHttpUrl,
  resolveDocumentExtension,
  resolveDownloadTarget,
} from '@/common/utils';

export interface MirrorDocumentResult {
  mirrored: boolean;
  url: string;
  isFolder?: boolean;
  isHtmlWarning?: boolean;
  isRestricted?: boolean;
  reason?: string;
}

interface DriveApiFileEntry {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
}

const MAX_MIRROR_BYTES = 200 * 1024 * 1024; // 200MB
const MAX_DRIVE_FOLDER_ZIP_BYTES = 150 * 1024 * 1024; // 150MB an toàn cho RAM server khi nén
const MAX_DRIVE_FOLDER_FILES = 300;
const MAX_DRIVE_FOLDER_DEPTH = 6;
const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';
const DRIVE_SHORTCUT_MIME = 'application/vnd.google-apps.shortcut';
const GOOGLE_EXPORT_MAP: Record<string, { mimeType: string; ext: string }> = {
  'application/vnd.google-apps.document': { mimeType: 'application/pdf', ext: '.pdf' },
  'application/vnd.google-apps.presentation': { mimeType: 'application/pdf', ext: '.pdf' },
  'application/vnd.google-apps.spreadsheet': {
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ext: '.xlsx',
  },
};

@Injectable()
export class StorageService {
  private readonly logger = new Logger(StorageService.name);
  private s3Client: S3Client | null = null;
  private readonly bucketName: string;
  private readonly publicUrl: string;
  private readonly isEnabled: boolean;

  constructor(private readonly configService: ConfigService) {
    this.isEnabled = this.configService.get<boolean>('storage.enabled', false);
    this.bucketName = this.configService.get<string>(
      'storage.bucketName',
      'engnest-media',
    );
    this.publicUrl = (
      this.configService.get<string>('storage.publicUrl', '') || ''
    ).replace(/\/+$/, '');

    const endpoint = this.configService.get<string>('storage.endpoint');
    const accessKeyId = this.configService.get<string>('storage.accessKeyId');
    const secretAccessKey = this.configService.get<string>(
      'storage.secretAccessKey',
    );

    if (this.isEnabled && endpoint && accessKeyId && secretAccessKey) {
      try {
        this.s3Client = new S3Client({
          region: 'auto',
          endpoint,
          credentials: {
            accessKeyId,
            secretAccessKey,
          },
        });
        this.logger.log(
          `Cloudflare R2 Storage ready (Bucket: ${this.bucketName}, Public CDN: ${this.publicUrl})`,
        );
      } catch (err: any) {
        this.logger.error(
          `Failed to initialize Cloudflare R2 S3 client: ${err.message}`,
        );
        this.s3Client = null;
      }
    } else {
      this.logger.warn(
        'Cloudflare R2 is disabled or missing credentials. Falling back to local disk storage.',
      );
    }
  }

  isR2Configured(): boolean {
    return Boolean(this.isEnabled && this.s3Client);
  }

  async uploadFile(
    buffer: Buffer,
    key: string,
    contentType: string,
    contentDisposition?: string,
  ): Promise<string> {
    if (!this.s3Client) {
      throw new Error('Cloudflare R2 is not configured or disabled');
    }

    const command = new PutObjectCommand({
      Bucket: this.bucketName,
      Key: key,
      Body: buffer,
      ContentType: contentType,
      ...(contentDisposition ? { ContentDisposition: contentDisposition } : {}),
    });

    await this.s3Client.send(command);
    return `${this.publicUrl}/${key}`;
  }

  async deleteFile(key: string): Promise<void> {
    if (!this.s3Client) return;

    try {
      const command = new DeleteObjectCommand({
        Bucket: this.bucketName,
        Key: key,
      });
      await this.s3Client.send(command);
      this.logger.log(`Deleted object from R2: ${key}`);
    } catch (err: any) {
      this.logger.error(
        `Failed to delete object from R2 (${key}): ${err.message}`,
      );
    }
  }

  getR2PublicUrl(): string {
    return this.publicUrl;
  }

  /**
   * Kiểm tra URL đã nằm trên Cloudflare R2 hay đường dẫn nội bộ chưa.
   */
  isAlreadyHostedOnR2(url?: string | null): boolean {
    const clean = (url || '').trim();
    if (!clean) return false;
    if (clean.startsWith('/uploads/')) return true;
    if (this.publicUrl && clean.startsWith(this.publicUrl)) return true;
    return /\.r2\.dev\//i.test(clean);
  }

  /**
   * Tự động tải file tài liệu (Google Drive file đơn hoặc link PDF/ZIP ngoài) lên Cloudflare R2.
   * Link thư mục Google Drive không tự kéo được không có API Key sẽ trả isFolder=true để giữ nguyên hoặc cảnh báo.
   */
  async mirrorDocumentUrlToR2(rawUrl: string): Promise<MirrorDocumentResult> {
    const trimmed = (rawUrl || '').trim();
    if (!trimmed) {
      return { mirrored: false, url: '' };
    }
    if (this.isAlreadyHostedOnR2(trimmed)) {
      return { mirrored: false, url: trimmed };
    }
    if (!this.isR2Configured()) {
      return {
        mirrored: false,
        url: trimmed,
        reason: 'Cloudflare R2 chưa được cấu hình trên môi trường này.',
      };
    }

    const target = resolveDownloadTarget(trimmed);
    const driveApiKey = (process.env.GOOGLE_DRIVE_API_KEY || '').trim();
    if (target.kind === 'redirect') {
      const folderRestricted = await this.checkIfGoogleDriveFolderRestricted(target.url);
      if (folderRestricted) {
        return {
          mirrored: false,
          isFolder: true,
          isRestricted: true,
          url: trimmed,
          reason:
            '⚠️ Cảnh báo: Thư mục Google Drive này đang bị khóa quyền xem ("Bị hạn chế"). Khách thanh toán xong sẽ KHÔNG mở/tải được! Vui lòng bật "Bất kỳ ai có đường liên kết – Người xem" hoặc dùng nút tải lên Cloudflare R2.',
        };
      }
      const folderId = extractGoogleDriveFolderId(trimmed);
      if (folderId && driveApiKey) {
        return this.mirrorGoogleDriveFolderToR2(folderId, trimmed, driveApiKey);
      }
      return {
        mirrored: false,
        isFolder: true,
        url: trimmed,
        reason:
          '⚠️ Link này sau khi khách thanh toán xong chỉ mở trang thư mục Google Drive để xem từng file, KHÔNG tự tải cả thư mục về máy ngay được. Nên dùng nút "Chọn cả thư mục (tự nén & đẩy Cloudflare R2)" nếu muốn khách tải trọn bộ về máy.',
      };
    }
    if (target.kind === 'local') {
      return { mirrored: false, url: trimmed };
    }

    let currentUrl = target.fetchUrl;
    let upstreamRes: globalThis.Response | null = null;

    try {
      for (let hop = 0; hop <= 5; hop++) {
        if (!isSafeRemoteHttpUrl(currentUrl)) {
          return {
            mirrored: false,
            url: trimmed,
            reason: '⚠️ Cảnh báo: Đường dẫn này không hợp lệ hoặc thuộc mạng nội bộ, khách thanh toán xong sẽ KHÔNG tải được.',
          };
        }
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 45000);
        let candidate: globalThis.Response;
        try {
          candidate = await fetch(currentUrl, {
            method: 'GET',
            redirect: 'manual',
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timer);
        }

        if (candidate.status >= 300 && candidate.status < 400) {
          const location = candidate.headers.get('location');
          await candidate.body?.cancel();
          if (!location) break;
          currentUrl = new URL(location, currentUrl).toString();
          if (currentUrl.includes('accounts.google.com')) {
            return {
              mirrored: false,
              isRestricted: true,
              url: trimmed,
              reason:
                '⚠️ Cảnh báo: Link này sau khi khách thanh toán xong sẽ KHÔNG tải được vì Google Drive đang khóa quyền xem/tải ("Bị hạn chế"). Vui lòng bật "Bất kỳ ai có đường liên kết – Người xem" hoặc tải file trực tiếp từ máy tính lên Cloudflare R2!',
            };
          }
          continue;
        }
        upstreamRes = candidate;
        break;
      }
    } catch (err: any) {
      this.logger.warn(`Mirror document fetch failed (${trimmed}): ${err?.message || err}`);
      return {
        mirrored: false,
        url: trimmed,
        reason:
          '⚠️ Cảnh báo: Link này sau khi khách thanh toán xong có thể KHÔNG tải được (không truy cập được tệp từ đường dẫn này). Vui lòng kiểm tra lại link hoặc tải tệp từ máy tính lên Cloudflare R2.',
      };
    }

    if (!upstreamRes || !upstreamRes.ok || !upstreamRes.body) {
      const status = upstreamRes?.status;
      await upstreamRes?.body?.cancel();
      if (status === 401 || status === 403) {
        return {
          mirrored: false,
          isRestricted: true,
          url: trimmed,
          reason:
            `⚠️ Cảnh báo: Link này sau khi khách thanh toán xong sẽ KHÔNG tải được vì nguồn đang chặn quyền truy cập (HTTP ${status}). Hãy mở quyền công khai ("Bất kỳ ai có đường liên kết – Người xem") hoặc tải tệp từ máy tính lên Cloudflare R2.`,
        };
      }
      return {
        mirrored: false,
        url: trimmed,
        reason: `⚠️ Cảnh báo: Link này sau khi khách thanh toán xong sẽ KHÔNG tải được (HTTP ${status || 'lỗi'}). Vui lòng kiểm tra lại link hoặc tải tệp từ máy tính lên Cloudflare R2.`,
      };
    }

    const contentType = upstreamRes.headers.get('content-type') || 'application/octet-stream';
    if (contentType.toLowerCase().includes('text/html')) {
      const finalUrl = upstreamRes.url || currentUrl;
      await upstreamRes.body.cancel();
      if (finalUrl.includes('accounts.google.com')) {
        return {
          mirrored: false,
          isRestricted: true,
          url: trimmed,
          reason:
            '⚠️ Cảnh báo: Link này sau khi khách thanh toán xong sẽ KHÔNG tải được vì Google Drive đang khóa quyền xem/tải ("Bị hạn chế"). Vui lòng bật "Bất kỳ ai có đường liên kết – Người xem" hoặc tải file từ máy tính lên Cloudflare R2!',
        };
      }
      const driveFileId = extractGoogleDriveFileId(trimmed);
      if (driveFileId && driveApiKey) {
        return this.mirrorGoogleDriveSingleFileViaApi(driveFileId, trimmed, driveApiKey);
      }
      return {
        mirrored: false,
        isHtmlWarning: true,
        url: trimmed,
        reason:
          '⚠️ Cảnh báo: Link này sau khi khách thanh toán xong sẽ KHÔNG tải thẳng về máy ngay được vì Google Drive không cho tải trực tiếp (tệp >100MB có trang cảnh báo hoặc là trang web). Khuyên dùng nút tải PDF/ZIP từ máy tính lên Cloudflare R2 để khách tải thẳng về máy.',
      };
    }

    const declaredLength = Number(upstreamRes.headers.get('content-length') || 0);
    if (declaredLength > MAX_MIRROR_BYTES) {
      await upstreamRes.body.cancel();
      return {
        mirrored: false,
        url: trimmed,
        reason: 'Tệp vượt quá giới hạn 200MB để đồng bộ tự động qua máy chủ.',
      };
    }

    const detectedExt = resolveDocumentExtension(
      currentUrl,
      contentType,
      upstreamRes.headers.get('content-disposition'),
    );
    if (!detectedExt || !ALLOWED_DOCUMENT_EXTS.has(detectedExt)) {
      await upstreamRes.body.cancel();
      return {
        mirrored: false,
        url: trimmed,
        reason: `Định dạng tệp (${detectedExt || contentType}) chưa được hỗ trợ tự đẩy lên Cloudflare R2.`,
      };
    }

    let buffer: Buffer;
    try {
      buffer = await this.readLimitedResponseBuffer(upstreamRes, MAX_MIRROR_BYTES);
    } catch (err: any) {
      this.logger.warn(`Mirror document stream failed (${trimmed}): ${err?.message || err}`);
      return {
        mirrored: false,
        url: trimmed,
        reason:
          err?.message === 'SIZE_EXCEEDED'
            ? 'Tệp vượt quá giới hạn 200MB để đồng bộ tự động qua máy chủ.'
            : 'Quá trình đọc file nguồn sang Cloudflare R2 bị gián đoạn.',
      };
    }

    const r2Key = `documents/doc-${Date.now()}-${randomBytes(8).toString('hex')}${detectedExt}`;
    const r2Url = await this.uploadFile(
      buffer,
      r2Key,
      contentType.split(';')[0].trim() || 'application/octet-stream',
      'attachment',
    );
    this.logger.log(`Mirrored external document to R2: ${r2Key} (${buffer.length} bytes)`);
    return {
      mirrored: true,
      url: r2Url,
    };
  }

  private async readLimitedResponseBuffer(
    res: globalThis.Response,
    maxBytes: number,
  ): Promise<Buffer> {
    if (!res.body) {
      throw new Error('Empty response body');
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    const reader = res.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel();
          throw new Error('SIZE_EXCEEDED');
        }
        chunks.push(Buffer.from(value));
      }
    }
    return Buffer.concat(chunks, totalBytes);
  }

  private async fetchWithTimeout(url: string, timeoutMs = 45000): Promise<globalThis.Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { method: 'GET', signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  private sanitizeZipSegment(name: string): string {
    const clean = (name || 'file')
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
      .replace(/\.\.+/g, '.')
      .trim();
    return clean || 'file';
  }

  private async mirrorGoogleDriveSingleFileViaApi(
    fileId: string,
    originalUrl: string,
    driveApiKey: string,
  ): Promise<MirrorDocumentResult> {
    try {
      const metaRes = await this.fetchWithTimeout(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?fields=id,name,mimeType,size&supportsAllDrives=true&key=${encodeURIComponent(driveApiKey)}`,
        15000,
      );
      if (!metaRes.ok) {
        const isForbidden = metaRes.status === 401 || metaRes.status === 403;
        return {
          mirrored: false,
          isRestricted: isForbidden,
          url: originalUrl,
          reason: isForbidden
            ? '⚠️ Cảnh báo: Link Google Drive này đang bị khóa quyền xem/tải ("Bị hạn chế"). Vui lòng bật "Bất kỳ ai có đường liên kết – Người xem" hoặc tải file từ máy tính lên Cloudflare R2!'
            : '⚠️ Cảnh báo: Không đọc được thông tin tệp từ Google Drive API. Vui lòng kiểm tra lại link hoặc tải tệp lên Cloudflare R2.',
        };
      }

      const meta = (await metaRes.json()) as DriveApiFileEntry;
      const exportCfg = GOOGLE_EXPORT_MAP[meta.mimeType];
      const downloadUrl = exportCfg
        ? `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/export?mimeType=${encodeURIComponent(exportCfg.mimeType)}&key=${encodeURIComponent(driveApiKey)}`
        : `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true&key=${encodeURIComponent(driveApiKey)}`;

      const fileRes = await this.fetchWithTimeout(downloadUrl, 90000);
      if (!fileRes.ok) {
        const isForbidden = fileRes.status === 401 || fileRes.status === 403;
        await fileRes.body?.cancel();
        return {
          mirrored: false,
          isRestricted: isForbidden,
          url: originalUrl,
          reason: isForbidden
            ? '⚠️ Cảnh báo: Chủ tệp Google Drive đã khóa quyền tải xuống. Khách thanh toán xong sẽ KHÔNG tải được!'
            : `⚠️ Cảnh báo: Không tải được tệp qua Google Drive API (HTTP ${fileRes.status}).`,
        };
      }

      const buffer = await this.readLimitedResponseBuffer(fileRes, MAX_MIRROR_BYTES);
      const ext =
        exportCfg?.ext ||
        resolveDocumentExtension(meta.name, meta.mimeType, null) ||
        '.pdf';
      if (!ALLOWED_DOCUMENT_EXTS.has(ext)) {
        return {
          mirrored: false,
          url: originalUrl,
          reason: `Định dạng tệp (${ext}) chưa được hỗ trợ tự đẩy lên Cloudflare R2.`,
        };
      }

      const r2Key = `documents/doc-${Date.now()}-${randomBytes(8).toString('hex')}${ext}`;
      const r2Url = await this.uploadFile(
        buffer,
        r2Key,
        exportCfg?.mimeType || meta.mimeType || 'application/octet-stream',
        'attachment',
      );
      this.logger.log(`Mirrored Google Drive file via API to R2: ${r2Key} (${buffer.length} bytes)`);
      return { mirrored: true, url: r2Url };
    } catch (err: any) {
      this.logger.warn(`Drive API single-file mirror failed (${fileId}): ${err?.message || err}`);
      return {
        mirrored: false,
        isHtmlWarning: true,
        url: originalUrl,
        reason:
          '⚠️ Cảnh báo: Tệp Google Drive vượt quá 200MB hoặc kết nối API bị gián đoạn. Hãy dùng nút tải PDF/ZIP trực tiếp từ máy tính lên Cloudflare R2.',
      };
    }
  }

  private async listDriveFolderChildren(
    folderId: string,
    driveApiKey: string,
  ): Promise<DriveApiFileEntry[]> {
    const entries: DriveApiFileEntry[] = [];
    let pageToken: string | undefined;

    do {
      const q = `'${folderId}' in parents and trashed = false`;
      const params = new URLSearchParams({
        q,
        fields: 'nextPageToken,files(id,name,mimeType,size)',
        pageSize: '1000',
        supportsAllDrives: 'true',
        includeItemsFromAllDrives: 'true',
        key: driveApiKey,
      });
      if (pageToken) params.set('pageToken', pageToken);

      const res = await this.fetchWithTimeout(
        `https://www.googleapis.com/drive/v3/files?${params.toString()}`,
        20000,
      );
      if (!res.ok) {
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

  private async mirrorGoogleDriveFolderToR2(
    rootFolderId: string,
    originalUrl: string,
    driveApiKey: string,
  ): Promise<MirrorDocumentResult> {
    try {
      const rootMetaRes = await this.fetchWithTimeout(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(rootFolderId)}?fields=id,name,mimeType&supportsAllDrives=true&key=${encodeURIComponent(driveApiKey)}`,
        15000,
      );
      if (!rootMetaRes.ok) {
        const isForbidden = rootMetaRes.status === 401 || rootMetaRes.status === 403;
        return {
          mirrored: false,
          isFolder: true,
          isRestricted: isForbidden,
          url: originalUrl,
          reason: isForbidden
            ? '⚠️ Cảnh báo: Thư mục Google Drive này đang bị khóa quyền ("Bị hạn chế"). Khách thanh toán xong sẽ KHÔNG mở/tải được!'
            : '⚠️ Cảnh báo: Link này sau khi khách thanh toán xong chỉ mở trang thư mục Google Drive (không đọc được thư mục qua Google API).',
        };
      }

      const rootMeta = (await rootMetaRes.json()) as DriveApiFileEntry;
      const rootFolderName = this.sanitizeZipSegment(rootMeta.name || 'tai-lieu-engnest');
      const visitedFolders = new Set<string>([rootFolderId]);
      const queue: Array<{ folderId: string; pathPrefix: string; depth: number }> = [
        { folderId: rootFolderId, pathPrefix: rootFolderName, depth: 0 },
      ];
      const filesToDownload: Array<{ entry: DriveApiFileEntry; zipPath: string }> = [];
      let estimatedBytes = 0;

      while (queue.length > 0) {
        const current = queue.shift()!;
        const children = await this.listDriveFolderChildren(current.folderId, driveApiKey);

        for (const item of children) {
          if (item.mimeType === DRIVE_SHORTCUT_MIME) continue;

          if (item.mimeType === DRIVE_FOLDER_MIME) {
            if (current.depth + 1 <= MAX_DRIVE_FOLDER_DEPTH && !visitedFolders.has(item.id)) {
              visitedFolders.add(item.id);
              queue.push({
                folderId: item.id,
                pathPrefix: `${current.pathPrefix}/${this.sanitizeZipSegment(item.name)}`,
                depth: current.depth + 1,
              });
            }
            continue;
          }

          if (item.mimeType.startsWith('application/vnd.google-apps.') && !GOOGLE_EXPORT_MAP[item.mimeType]) {
            continue;
          }

          filesToDownload.push({
            entry: item,
            zipPath: `${current.pathPrefix}/${this.sanitizeZipSegment(item.name)}`,
          });

          if (filesToDownload.length > MAX_DRIVE_FOLDER_FILES) {
            return {
              mirrored: false,
              isFolder: true,
              url: originalUrl,
              reason: `⚠️ Thư mục Google Drive có quá nhiều tệp (>${MAX_DRIVE_FOLDER_FILES} tệp), hệ thống giữ link thư mục Drive. Nếu muốn đóng gói .zip lên Cloudflare R2, hãy tải về máy rồi dùng nút "Chọn cả thư mục".`,
            };
          }

          estimatedBytes += Number(item.size || 0);
          if (estimatedBytes > MAX_DRIVE_FOLDER_ZIP_BYTES) {
            return {
              mirrored: false,
              isFolder: true,
              url: originalUrl,
              reason:
                '⚠️ Thư mục Google Drive nặng hơn 150MB nên giữ link thư mục Drive để tránh quá tải server. Nếu muốn nén .zip lên Cloudflare R2, hãy dùng nút "Chọn cả thư mục" từ máy tính.',
            };
          }
        }
      }

      if (filesToDownload.length === 0) {
        return {
          mirrored: false,
          isFolder: true,
          url: originalUrl,
          reason:
            '⚠️ Cảnh báo: Thư mục Google Drive này không có tệp nào tải được (thư mục trống hoặc chỉ chứa lối tắt).',
        };
      }

      const zip = new JSZip();
      let downloadedBytes = 0;

      for (const { entry, zipPath } of filesToDownload) {
        const exportCfg = GOOGLE_EXPORT_MAP[entry.mimeType];
        const fileUrl = exportCfg
          ? `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(entry.id)}/export?mimeType=${encodeURIComponent(exportCfg.mimeType)}&key=${encodeURIComponent(driveApiKey)}`
          : `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(entry.id)}?alt=media&supportsAllDrives=true&key=${encodeURIComponent(driveApiKey)}`;

        const fileRes = await this.fetchWithTimeout(fileUrl, 60000);
        if (!fileRes.ok) {
          const isForbidden = fileRes.status === 401 || fileRes.status === 403;
          await fileRes.body?.cancel();
          return {
            mirrored: false,
            isFolder: true,
            isRestricted: isForbidden,
            url: originalUrl,
            reason: isForbidden
              ? `⚠️ Cảnh báo: Tệp "${entry.name}" trong thư mục đang bị khóa quyền tải xuống. Khách thanh toán xong sẽ KHÔNG tải được!`
              : `⚠️ Không tải được tệp "${entry.name}" qua Google Drive API (HTTP ${fileRes.status}).`,
          };
        }

        const remainingBudget = MAX_DRIVE_FOLDER_ZIP_BYTES - downloadedBytes;
        const fileBuffer = await this.readLimitedResponseBuffer(fileRes, remainingBudget);
        downloadedBytes += fileBuffer.length;

        const finalZipPath =
          exportCfg && !zipPath.toLowerCase().endsWith(exportCfg.ext)
            ? `${zipPath}${exportCfg.ext}`
            : zipPath;
        zip.file(finalZipPath, fileBuffer);
      }

      const zipBuffer = await zip.generateAsync({
        type: 'nodebuffer',
        compression: 'DEFLATE',
        compressionOptions: { level: 5 },
      });

      if (zipBuffer.length > MAX_MIRROR_BYTES) {
        return {
          mirrored: false,
          isFolder: true,
          url: originalUrl,
          reason: '⚠️ Thư mục sau khi nén vượt quá 200MB. Vui lòng giữ link Drive hoặc nén/tải từ máy tính.',
        };
      }

      const r2Key = `documents/folder-${Date.now()}-${randomBytes(8).toString('hex')}.zip`;
      const r2Url = await this.uploadFile(zipBuffer, r2Key, 'application/zip', 'attachment');
      this.logger.log(
        `Mirrored Google Drive folder (${filesToDownload.length} files, ${zipBuffer.length} bytes zip) to R2: ${r2Key}`,
      );
      return {
        mirrored: true,
        url: r2Url,
      };
    } catch (err: any) {
      const status = err?.status;
      this.logger.warn(`Drive API folder mirror failed (${rootFolderId}): ${err?.message || err}`);
      if (status === 401 || status === 403) {
        return {
          mirrored: false,
          isFolder: true,
          isRestricted: true,
          url: originalUrl,
          reason:
            '⚠️ Cảnh báo: Thư mục Google Drive bị chặn quyền truy cập qua API (HTTP ' +
            status +
            '). Khách thanh toán xong có thể KHÔNG tải được!',
        };
      }
      return {
        mirrored: false,
        isFolder: true,
        url: originalUrl,
        reason:
          err?.message === 'SIZE_EXCEEDED'
            ? '⚠️ Thư mục Google Drive vượt quá 150MB, hệ thống giữ link thư mục Drive. Nếu muốn nén .zip lên Cloudflare R2, hãy dùng nút "Chọn cả thư mục".'
            : '⚠️ Không thể tự nén thư mục Google Drive này sang Cloudflare R2; hệ thống giữ link Drive như mặc định.',
      };
    }
  }

  private async checkIfGoogleDriveFolderRestricted(folderUrl: string): Promise<boolean> {
    if (!isSafeRemoteHttpUrl(folderUrl)) return false;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      let res: globalThis.Response;
      try {
        res = await fetch(folderUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
      const location = res.headers.get('location') || '';
      await res.body?.cancel();
      if (res.status === 401 || res.status === 403) return true;
      if (res.status >= 300 && res.status < 400 && location.includes('accounts.google.com')) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }
}
