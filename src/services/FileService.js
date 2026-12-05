import { BaseService } from './BaseService.js'

// A file id is a Mongo ObjectId. The download path is built from it, so it is
// checked first: nothing else ever reaches the URL.
const FILE_ID_RE = /^[a-f0-9]{24}$/i

// The roles a workspace file may require of its readers (the server's
// WORKSPACE_ROLES).
export const WORKSPACE_FILE_MIN_ROLES = Object.freeze([
  'owner',
  'admin',
  'editor',
  'viewer',
  'guest'
])

const _isSet = (value) => value !== undefined && value !== null && value !== ''

// The workspace-file options of an upload: `{ visibility: 'workspace',
// workspaceId, minRole }`. A workspace file belongs to a workspace, not a
// project, so a project id is refused and the context project is not added.
// `minRole` is refused at any other visibility. Throws on a bad value.
const _workspaceUploadFields = (options) => {
  if (options.visibility !== 'workspace') {
    if (_isSet(options.minRole)) {
      throw new Error("minRole needs visibility: 'workspace'")
    }
    return null
  }
  if (typeof options.workspaceId !== 'string' || !FILE_ID_RE.test(options.workspaceId)) {
    throw new Error('A workspace file needs a workspaceId (a workspace id)')
  }
  if (!WORKSPACE_FILE_MIN_ROLES.includes(options.minRole)) {
    throw new Error(
      `A workspace file needs a minRole: one of ${WORKSPACE_FILE_MIN_ROLES.join(', ')}`
    )
  }
  if (_isSet(options.projectId)) {
    throw new Error('A workspace file has no projectId')
  }
  return { workspaceId: options.workspaceId, minRole: options.minRole }
}

export class FileService extends BaseService {
  // ==================== FILE METHODS ====================

  /**
   * Upload one file (POST /core/files/upload).
   *
   * @param {File|Blob} file
   * @param {Object} [options]
   * @param {string} [options.projectId] - Defaults to the context project
   *   (never for a workspace file)
   * @param {'private'|'project'|'public'|'workspace'} [options.visibility] -
   *   The server default is 'public'. 'workspace' makes a file that only the
   *   uploader and the workspace's members at or above `minRole` can read,
   *   through `downloadFile()` (signed in) — never through `getFileUrl()`.
   * @param {string} [options.workspaceId] - For 'workspace': the workspace id
   *   (the uploader must hold `minRole` or above there)
   * @param {'owner'|'admin'|'editor'|'viewer'|'guest'} [options.minRole] - For
   *   'workspace': the least workspace role a reader needs
   * @param {string[]} [options.tags]
   * @param {Object} [options.metadata]
   */
  async uploadFile(file, options = {}) {
    this._requireReady('uploadFile')
    if (!file) {
      throw new Error('File is required for upload')
    }
    const workspaceFields = _workspaceUploadFields(options)

    const formData = new FormData()
    formData.append('file', file)

    // Add optional parameters only if they exist
    const hasProjectIdOption = Object.hasOwn(options, 'projectId')
    const projectId = workspaceFields
      ? null
      : hasProjectIdOption
        ? options.projectId
        : this._context.project?.id
    if (projectId != null && projectId !== '') {
      formData.append('projectId', projectId)
    }
    if (options.tags) {
      formData.append('tags', JSON.stringify(options.tags))
    }
    if (options.visibility) {
      formData.append('visibility', options.visibility || 'public')
    }
    if (workspaceFields) {
      formData.append('workspaceId', workspaceFields.workspaceId)
      formData.append('minRole', workspaceFields.minRole)
    }
    if (options.metadata) {
      formData.append('metadata', JSON.stringify(options.metadata))
    }

    try {
      const response = await this._request('/files/upload', {
        method: 'POST',
        body: formData,
        headers: {}, // Let browser set Content-Type for FormData
        methodName: 'uploadFile'
      })

      if (!response.success) {
        throw new Error(response.message)
      }

      return response.data
    } catch (error) {
      throw new Error(`File upload failed: ${error.message}`, { cause: error })
    }
  }

  async updateProjectIcon(projectId, iconFile) {
    this._requireReady('updateProjectIcon')
    if (!projectId || !iconFile) {
      throw new Error('Project ID and icon file are required')
    }

    const formData = new FormData()
    formData.append('icon', iconFile)
    formData.append('projectId', projectId)

    try {
      const response = await this._request('/files/upload-project-icon', {
        method: 'POST',
        body: formData,
        headers: {}, // Let browser set Content-Type for FormData
        methodName: 'updateProjectIcon'
      })
      if (response.success) {
        return response.data
      }
      throw new Error(response.message)
    } catch (error) {
      throw new Error(`Failed to update project icon: ${error.message}`, {
        cause: error
      })
    }
  }

  // ==================== FILE HELPER METHODS ====================

  /**
   * Helper method to upload file with validation
   */
  async uploadFileWithValidation(file, options = {}) {
    if (!file) {
      throw new Error('File is required')
    }

    // Validate file size (optional)
    const maxSize = options.maxSize || 10 * 1024 * 1024 // 10MB default
    if (file.size > maxSize) {
      throw new Error(
        `File size exceeds maximum allowed size of ${maxSize / (1024 * 1024)}MB`
      )
    }

    // Validate file type (optional)
    const allowedTypes = options.allowedTypes || [
      'image/*',
      'application/pdf',
      'text/*'
    ]
    if (allowedTypes.length > 0) {
      const isValidType = allowedTypes.some((type) => {
        if (type.endsWith('/*')) {
          return file.type.startsWith(type.replace('/*', ''))
        }
        return file.type === type
      })

      if (!isValidType) {
        throw new Error(
          `File type '${file.type}' is not allowed. Allowed types: ${allowedTypes.join(', ')}`
        )
      }
    }

    return await this.uploadFile(file, options)
  }

  /**
   * Helper method to upload image file specifically
   */
  async uploadImage(imageFile, options = {}) {
    const imageOptions = {
      ...options,
      allowedTypes: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'],
      maxSize: options.maxSize || 5 * 1024 * 1024 // 5MB for images
    }

    return await this.uploadFileWithValidation(imageFile, imageOptions)
  }

  /**
   * Helper method to upload document file
   */
  async uploadDocument(documentFile, options = {}) {
    const documentOptions = {
      ...options,
      allowedTypes: [
        'application/pdf',
        'text/plain',
        'application/msword',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
      ],
      maxSize: options.maxSize || 20 * 1024 * 1024 // 20MB for documents
    }

    return await this.uploadFileWithValidation(documentFile, documentOptions)
  }

  /**
   * Helper method to get file URL by ID — the PUBLIC route. It serves only a
   * `visibility: 'public'` file; read any other file with `downloadFile()`.
   */
  getFileUrl(fileId) {
    if (!fileId) {
      throw new Error('File ID is required')
    }
    return `${this._apiUrl}/core/files/public/${fileId}/download`
  }

  /**
   * Helper method to validate file before upload
   */
  validateFile(file, options = {}) {
    const errors = []

    if (!file) {
      errors.push('File is required')
      return errors
    }

    // Check file size
    const maxSize = options.maxSize || 10 * 1024 * 1024
    if (file.size > maxSize) {
      errors.push(
        `File size (${(file.size / (1024 * 1024)).toFixed(2)}MB) exceeds maximum allowed size of ${maxSize / (1024 * 1024)}MB`
      )
    }

    // Check file type
    const allowedTypes = options.allowedTypes || []
    if (allowedTypes.length > 0) {
      const isValidType = allowedTypes.some((type) => {
        if (type.endsWith('/*')) {
          return file.type.startsWith(type.replace('/*', ''))
        }
        return file.type === type
      })

      if (!isValidType) {
        errors.push(
          `File type '${file.type}' is not allowed. Allowed types: ${allowedTypes.join(', ')}`
        )
      }
    }

    return errors
  }

  /**
   * Helper method to create FormData with file and metadata
   */
  createFileFormData(file, metadata = {}) {
    const formData = new FormData()
    formData.append('file', file)

    // Add metadata as JSON string
    if (Object.keys(metadata).length > 0) {
      formData.append('metadata', JSON.stringify(metadata))
    }

    return formData
  }

  /**
   * Helper method to upload multiple files
   */
  async uploadMultipleFiles(files, options = {}) {
    if (!Array.isArray(files) || files.length === 0) {
      throw new Error('Files array is required and must not be empty')
    }

    const uploadPromises = files.map((file) => this.uploadFile(file, options))
    const results = await Promise.allSettled(uploadPromises)

    return results.map((result, index) => ({
      file: files[index],
      success: result.status === 'fulfilled',
      data: result.status === 'fulfilled' ? result.value : null,
      error: result.status === 'rejected' ? result.reason.message : null
    }))
  }

  // ==================== PROJECT FILE UPLOAD ====================

  /**
   * Upload a file to the server and add its metadata to the project files map.
   *
   * Uses the project key from symbols.json (passed via context or options) to
   * associate the upload with a project. After upload, patches the project's
   * `files` map with a metadata entry matching the format used in the local
   * `files/` directory (content.src, key, type, format).
   *
   * @param {File|Blob} file - The file to upload
   * @param {Object} options
   * @param {string} options.key - File key in the project files map (defaults to file.name)
   * @param {string} options.projectId - Project ID (falls back to context)
   * @param {string} options.projectKey - Project key from symbols.json (falls back to context.appKey)
   * @param {string} options.visibility - File visibility (default: 'public')
   * @param {string[]} options.tags - Tags for the uploaded file
   * @param {Object} options.metadata - Extra metadata for the upload
   * @param {string} options.branch - Project branch (default: 'main')
   * @returns {Object} The file metadata entry that was added to the project
   */
  async uploadProjectFile(file, options = {}) {
    this._requireReady('uploadProjectFile')
    if (!file) {
      throw new Error('File is required for upload')
    }
    // A project file's entry links the PUBLIC route (getFileUrl), which a
    // workspace file never answers.
    if (options.visibility === 'workspace') {
      throw new Error("A project file cannot have visibility: 'workspace'")
    }

    const fileKey = options.key || file.name
    if (!fileKey) {
      throw new Error(
        'File key is required (provide options.key or a file with a name)'
      )
    }

    // Upload the file to the server
    const uploadData = await this.uploadFile(file, {
      projectId: options.projectId,
      visibility: options.visibility || 'public',
      tags: options.tags,
      metadata: options.metadata
    })

    // Build the file metadata entry (same format as files/ directory)
    const fileId = uploadData._id || uploadData.id
    const format = _extractFormat(fileKey, uploadData)
    const entry = {
      content: {
        src: this.getFileUrl(fileId)
      },
      code: '',
      key: fileKey,
      type: 'file',
      format
    }

    // Patch the project files map on the server
    // `_sibling`: with `lazyServices` the project service may load here.
    const projectService = await this._sibling('project')
    const projectId = options.projectId || this._context.project?.id
    if (projectService && projectId) {
      const branch = options.branch || 'main'
      const changes = [['update', ['files', fileKey], entry]]
      await projectService.applyProjectChanges(projectId, changes, { branch })
    }

    return entry
  }

  /**
   * Upload multiple files to the project files map.
   *
   * @param {Array<File|Blob>} files - Files to upload
   * @param {Object} options - Same options as uploadProjectFile (key is derived from each file name)
   * @returns {Array<Object>} Results with success/error status and metadata entries
   */
  async uploadMultipleProjectFiles(files, options = {}) {
    if (!Array.isArray(files) || files.length === 0) {
      throw new Error('Files array is required and must not be empty')
    }

    const results = []
    for (const file of files) {
      try {
        const entry = await this.uploadProjectFile(file, {
          ...options,
          key: file.name || options.key
        })
        results.push({ file, success: true, data: entry, error: null })
      } catch (error) {
        results.push({ file, success: false, data: null, error: error.message })
      }
    }

    return results
  }

  // ==================== FILE CRUD ====================

  /**
   * Fetch file metadata by id (no content). Access control scoped to
   * owner + shared-project members on the server.
   * @param {string} fileId
   * @returns {Promise<object>}
   */
  async getFile(fileId) {
    if (!fileId) throw new Error('fileId is required')
    return this._call('getFile', `/files/${fileId}`)
  }

  /**
   * Download a file's CONTENT as text, authenticated.
   *
   * `getFileUrl()` builds the PUBLIC route (`/core/files/public/:id/download`),
   * which by design only serves files uploaded as `visibility: 'public'`. A
   * private file returns 404 there, and its raw GCS object URL returns 403
   * because that bucket is not world-readable — so a caller holding a private
   * file had no way to read its own upload back at all. This is the
   * authenticated companion (`GET /core/files/:id/download`, requireAuth),
   * which is the correct route for anything not deliberately published.
   *
   * Returns text — callers parse (these are documents: JSON, markdown, csv).
   *
   * @param {string} fileId
   * @returns {Promise<string>}
   */
  async downloadFileContent(fileId) {
    if (!fileId) throw new Error('fileId is required')
    const res = await this._call(
      'downloadFileContent',
      `/files/${fileId}/download`,
      {
        raw: true
      }
    )
    if (typeof res === 'string') return res
    if (res && typeof res.text === 'function') return await res.text()
    // An enveloped/parsed body still round-trips to the document text.
    return typeof res === 'object' ? JSON.stringify(res) : String(res)
  }

  /**
   * Download a file's BYTES, signed in (GET /core/files/:id/download, with the
   * bearer). For any file the caller may read: their own, a project file of
   * their project, a workspace file of a workspace where they hold its
   * minimum role, a public one. No JSON parse, so a PDF or a DOCX arrives
   * intact. A file the caller may not read and a missing file both reject
   * with `status: 404`.
   *
   * @param {string} fileId - The file id (a 24-hex id)
   * @param {Object} [options]
   * @param {'blob'|'arrayBuffer'} [options.as='blob'] - The type of `data`
   * @param {AbortSignal} [options.signal]
   * @returns {Promise<{ data: Blob|ArrayBuffer, contentType: string, size: number }>}
   */
  async downloadFile(fileId, { as = 'blob', signal } = {}) {
    this._requireReady('downloadFile')
    if (typeof fileId !== 'string' || !FILE_ID_RE.test(fileId)) {
      throw new Error('fileId must be a file id')
    }
    if (as !== 'blob' && as !== 'arrayBuffer') {
      throw new Error("downloadFile: `as` must be 'blob' or 'arrayBuffer'")
    }
    const response = await this._request(`/files/${fileId}/download`, {
      method: 'GET',
      methodName: 'downloadFile',
      responseType: 'response',
      // The route never redirects: a redirect is refused, never followed with
      // the bearer's request.
      redirect: 'error',
      ...(signal ? { signal } : {})
    })
    const contentType =
      response.headers?.get?.('content-type') || 'application/octet-stream'
    const data =
      as === 'arrayBuffer' ? await response.arrayBuffer() : await response.blob()
    const size = as === 'arrayBuffer' ? data.byteLength : data.size
    return { data, contentType, size }
  }

  /**
   * Extract real text from an uploaded document, server-side (docx/pdf).
   * `GET /core/files/:fileId/extract-text` reuses the SAME auth-checked
   * `FileService.downloadFile` read `downloadFileContent()` above uses, then
   * runs `FileTextExtractionService` (mammoth for docx, pdf-parse for pdf).
   *
   * Unlike `downloadFileContent()`, this endpoint always replies with the
   * standard `{success, data}` envelope — no raw/text-vs-object ambiguity —
   * so this uses the plain (non-`raw`) `_call` shape (same as `getFile()`)
   * and returns the unwrapped `data` object directly.
   *
   * On success, `data` is
   * `{fileId, name, mimeType, text, truncated, wordCount, pageCount, format}`.
   * `truncated: true` means the extracted text was capped at ~500k chars.
   *
   * Failure modes surface as a thrown `Error` (message from the server,
   * `.status` set by `_request`) rather than being swallowed — the server
   * distinguishes: unsupported file type (415, `unsupported_type`), input
   * too large (413, `file_too_large`), corrupt/unparseable document (422,
   * `extraction_failed`), and extraction taking too long (504,
   * `extraction_timeout`).
   *
   * @param {string} fileId
   * @returns {Promise<{fileId: string, name: string, mimeType: string, text: string, truncated: boolean, wordCount: number, pageCount: number|null, format: 'pdf'|'docx'}>}
   */
  async extractFileText(fileId) {
    if (!fileId) throw new Error('fileId is required')
    return this._call('extractFileText', `/files/${fileId}/extract-text`)
  }

  /**
   * Patch file metadata (tags, visibility, metadata). Not for binary
   * content — replace by re-uploading.
   * @param {string} fileId
   * @param {{tags?: Array<string>, visibility?: string, metadata?: object}} updates
   */
  async updateFile(fileId, updates = {}) {
    if (!fileId) throw new Error('fileId is required')
    return this._call('updateFile', `/files/${fileId}`, {
      method: 'PUT',
      body: updates
    })
  }

  /**
   * Delete a file. Owner-only on the server. Also removes from R2.
   * @param {string} fileId
   */
  async deleteFile(fileId) {
    if (!fileId) throw new Error('fileId is required')
    return this._call('deleteFile', `/files/${fileId}`, { method: 'DELETE' })
  }

  /**
   * List the authenticated user's own uploads. Paginated.
   * @param {{page?: number, limit?: number, sortBy?: string, sortOrder?: 'asc' | 'desc'}} [options]
   */
  async listMyUploads({ page = 1, limit = 20, sortBy, sortOrder } = {}) {
    const qs = new URLSearchParams({ page: String(page), limit: String(limit) })
    if (sortBy) qs.append('sortBy', sortBy)
    if (sortOrder) qs.append('sortOrder', sortOrder)
    // page/limit always populated via defaults, so the query string is
    // always non-empty — no need for a literal-fallback branch.
    return this._call('listMyUploads', `/files/my-uploads?${qs.toString()}`)
  }

  /**
   * Upload a marketplace thumbnail. Admin-gated on the server (temporary
   * until the marketplace schema carries a seller FK). Multipart — R2 +
   * CDN-worker pipeline owned by the SCREENSHOTS agent, routed by SERVER.
   *
   * @param {File | Blob} thumbnailFile - image bytes
   * @param {{itemId: string, kind: string}} args - itemId: slug
   *   (alphanumerics + dashes, ≤64 chars); kind: one of the server's
   *   KIND_WHITELIST (e.g. 'template', 'component', 'page').
   * @returns {Promise<object>} - server response {thumbnailUrl, …}
   */
  async uploadMarketplaceThumbnail(thumbnailFile, { itemId, kind } = {}) {
    this._requireReady('uploadMarketplaceThumbnail')
    if (!thumbnailFile) throw new Error('thumbnailFile is required')
    if (!itemId) throw new Error('itemId is required')
    if (!kind) throw new Error('kind is required')
    const formData = new FormData()
    formData.append('file', thumbnailFile)
    formData.append('itemId', itemId)
    formData.append('kind', kind)
    const response = await this._request('/marketplace/thumbnail', {
      method: 'POST',
      body: formData,
      headers: {}, // let browser set Content-Type for FormData
      methodName: 'uploadMarketplaceThumbnail'
    })
    if (response?.success) return response.data
    throw new Error(
      response?.message || 'Failed to upload marketplace thumbnail'
    )
  }
}

function _extractFormat(fileKey, uploadData) {
  if (uploadData.extension) return uploadData.extension.toLowerCase()
  const dotIdx = fileKey.lastIndexOf('.')
  if (dotIdx !== -1) return fileKey.slice(dotIdx + 1).toLowerCase()
  return ''
}
