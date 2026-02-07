/**
 * Git Downloader - Download files and folders from GitHub and GitLab repositories
 * Supports both GitHub and GitLab APIs for downloading repository contents
 */

const TOKEN_STORAGE_KEY = 'git-downloader-token';

// ===== Token Storage =====
function loadSavedToken() {
    try {
        return localStorage.getItem(TOKEN_STORAGE_KEY);
    } catch (e) {
        return null;
    }
}

function saveToken(token) {
    try {
        if (token) {
            localStorage.setItem(TOKEN_STORAGE_KEY, token);
        } else {
            localStorage.removeItem(TOKEN_STORAGE_KEY);
        }
        return true;
    } catch (e) {
        return false;
    }
}

// ===== Base Provider Class =====
class GitProvider {
    constructor() {
        this.token = null;
        this.rateLimit = { remaining: null, limit: null };
        this.downloadedFiles = 0;
        this.totalFiles = 0;
        this.abortController = null;
    }

    setToken(token) {
        this.token = token?.trim() || null;
    }

    updateProgress(text, percent, details = '') {
        const progressSection = document.getElementById('progress-section');
        const progressText = document.getElementById('progress-text');
        const progressPercent = document.getElementById('progress-percent');
        const progressFill = document.getElementById('progress-fill');
        const progressDetails = document.getElementById('progress-details');

        progressSection.classList.add('visible');
        progressText.textContent = text;
        progressPercent.textContent = `${percent}%`;
        progressFill.style.width = `${percent}%`;
        progressDetails.textContent = details;
    }

    updateRateLimitDisplay() {
        const rateLimitInfo = document.getElementById('rate-limit-info');
        const rateRemaining = document.getElementById('rate-remaining');
        const rateLimit = document.getElementById('rate-limit');

        if (this.rateLimit.remaining !== null) {
            rateLimitInfo.classList.add('visible');
            rateRemaining.textContent = this.rateLimit.remaining;
            rateLimit.textContent = this.rateLimit.limit;
        }
    }

    cancel() {
        if (this.abortController) {
            this.abortController.abort();
        }
    }
}

// ===== GitHub Provider =====
class GitHubProvider extends GitProvider {
    constructor() {
        super();
        this.apiBase = 'https://api.github.com';
        this.name = 'GitHub';
    }

    getHeaders() {
        const headers = {
            'Accept': 'application/vnd.github.v3+json',
        };
        if (this.token) {
            headers['Authorization'] = `Bearer ${this.token}`;
        }
        return headers;
    }

    parseUrl(url) {
        const urlObj = new URL(url);
        const pathParts = urlObj.pathname.split('/').filter(Boolean);
        
        if (pathParts.length < 2) {
            throw new Error('Invalid GitHub URL: missing owner or repository');
        }

        const owner = pathParts[0];
        const repo = pathParts[1];
        
        let branch = 'main';
        let path = '';
        let type = 'tree';

        if (pathParts.length >= 4) {
            type = pathParts[2];
            branch = pathParts[3];
            path = pathParts.slice(4).join('/');
        } else if (pathParts.length === 3) {
            if (pathParts[2] === 'tree' || pathParts[2] === 'blob') {
                type = pathParts[2];
            }
        }

        return { owner, repo, branch, path, type };
    }

    async fetchContents(owner, repo, path, branch) {
        const url = `${this.apiBase}/repos/${owner}/${repo}/contents/${path}?ref=${branch}`;
        
        const response = await fetch(url, {
            headers: this.getHeaders(),
            signal: this.abortController?.signal
        });

        this.rateLimit.remaining = response.headers.get('X-RateLimit-Remaining');
        this.rateLimit.limit = response.headers.get('X-RateLimit-Limit');
        this.updateRateLimitDisplay();

        if (!response.ok) {
            if (response.status === 404) {
                throw new Error('Repository, branch, or path not found. Please check the URL.');
            } else if (response.status === 403) {
                const resetTime = response.headers.get('X-RateLimit-Reset');
                const resetDate = resetTime ? new Date(resetTime * 1000).toLocaleTimeString() : 'soon';
                throw new Error(`API rate limit exceeded. Try again at ${resetDate} or add a token.`);
            } else if (response.status === 401) {
                throw new Error('Invalid token. Please check your token and try again.');
            }
            throw new Error(`GitHub API error: ${response.status} ${response.statusText}`);
        }

        return response.json();
    }

    async downloadSingleFile(owner, repo, path, branch, filename) {
        const content = await this.fetchContents(owner, repo, path, branch);
        
        if (Array.isArray(content)) {
            throw new Error('This URL points to a folder. Use folder download instead.');
        }

        if (content.type !== 'file') {
            throw new Error('Unable to download this content type.');
        }

        let blob;
        if (content.content) {
            const binaryString = atob(content.content);
            const bytes = new Uint8Array(binaryString.length);
            for (let i = 0; i < binaryString.length; i++) {
                bytes[i] = binaryString.charCodeAt(i);
            }
            blob = new Blob([bytes]);
        } else if (content.download_url) {
            const response = await fetch(content.download_url, {
                signal: this.abortController?.signal
            });
            blob = await response.blob();
        } else {
            throw new Error('Unable to get file content.');
        }

        saveAs(blob, filename || content.name);
        return { name: content.name, size: content.size };
    }

    async fetchAllFiles(owner, repo, path, branch, basePath = '') {
        const contents = await this.fetchContents(owner, repo, path, branch);
        let files = [];

        if (!Array.isArray(contents)) {
            return [{ ...contents, relativePath: contents.name }];
        }

        for (const item of contents) {
            if (this.abortController?.signal.aborted) {
                throw new Error('Download cancelled');
            }

            const relativePath = basePath ? `${basePath}/${item.name}` : item.name;

            if (item.type === 'file') {
                files.push({ ...item, relativePath });
            } else if (item.type === 'dir') {
                const subFiles = await this.fetchAllFiles(owner, repo, item.path, branch, relativePath);
                files = files.concat(subFiles);
            }
        }

        return files;
    }

    async downloadFolder(owner, repo, path, branch, folderName) {
        this.downloadedFiles = 0;
        
        this.updateProgress('Scanning folder structure...', 0);
        const files = await this.fetchAllFiles(owner, repo, path, branch);
        
        this.totalFiles = files.length;
        
        if (this.totalFiles === 0) {
            throw new Error('No files found in this folder.');
        }

        this.updateProgress(`Found ${this.totalFiles} files. Starting download...`, 5);

        const zip = new JSZip();
        const rootFolder = folderName || path.split('/').pop() || repo;

        for (const file of files) {
            if (this.abortController?.signal.aborted) {
                throw new Error('Download cancelled');
            }

            try {
                let content;
                if (file.content) {
                    content = atob(file.content);
                } else if (file.download_url) {
                    const response = await fetch(file.download_url, {
                        signal: this.abortController?.signal
                    });
                    content = await response.arrayBuffer();
                } else {
                    const fileData = await this.fetchContents(owner, repo, file.path, branch);
                    if (fileData.content) {
                        content = atob(fileData.content);
                    } else if (fileData.download_url) {
                        const response = await fetch(fileData.download_url, {
                            signal: this.abortController?.signal
                        });
                        content = await response.arrayBuffer();
                    }
                }

                if (content) {
                    zip.file(`${rootFolder}/${file.relativePath}`, content, { binary: true });
                }

                this.downloadedFiles++;
                const progress = Math.round((this.downloadedFiles / this.totalFiles) * 90) + 5;
                this.updateProgress(
                    `Downloading files...`,
                    progress,
                    `${this.downloadedFiles}/${this.totalFiles} files processed`
                );
            } catch (error) {
                console.warn(`Failed to download: ${file.relativePath}`, error);
            }
        }

        this.updateProgress('Generating ZIP file...', 95);
        const zipBlob = await zip.generateAsync({ 
            type: 'blob',
            compression: 'DEFLATE',
            compressionOptions: { level: 6 }
        });

        this.updateProgress('Complete!', 100);
        saveAs(zipBlob, `${rootFolder}.zip`);

        return { 
            name: `${rootFolder}.zip`, 
            filesCount: this.downloadedFiles,
            size: zipBlob.size 
        };
    }
}

// ===== GitLab Provider =====
class GitLabProvider extends GitProvider {
    constructor(host = 'gitlab.com') {
        super();
        this.host = host;
        this.apiBase = `https://${host}/api/v4`;
        this.name = 'GitLab';
    }

    getHeaders() {
        const headers = {
            'Accept': 'application/json',
        };
        if (this.token) {
            headers['PRIVATE-TOKEN'] = this.token;
        }
        return headers;
    }

    parseUrl(url) {
        const urlObj = new URL(url);
        this.host = urlObj.hostname;
        this.apiBase = `https://${this.host}/api/v4`;
        
        const pathParts = urlObj.pathname.split('/').filter(Boolean);
        
        if (pathParts.length < 2) {
            throw new Error('Invalid GitLab URL: missing namespace or project');
        }

        // GitLab URLs can have nested namespaces: /group/subgroup/project/-/tree/branch/path
        // Find the separator "/-/" which precedes tree/blob
        const separatorIndex = pathParts.indexOf('-');
        
        let namespace, project, branch, path, type;

        if (separatorIndex !== -1 && separatorIndex >= 2) {
            // URL format: /namespace/project/-/tree/branch/path
            namespace = pathParts.slice(0, separatorIndex - 1).join('/');
            project = pathParts[separatorIndex - 1];
            type = pathParts[separatorIndex + 1] || 'tree'; // 'tree' or 'blob'
            branch = pathParts[separatorIndex + 2] || 'main';
            path = pathParts.slice(separatorIndex + 3).join('/');
        } else {
            // Simple URL format without /-/: /namespace/project
            namespace = pathParts[0];
            project = pathParts[1];
            type = 'tree';
            branch = 'main';
            path = '';

            // Check for /tree/ or /blob/ patterns without /-/
            const treeIndex = pathParts.indexOf('tree');
            const blobIndex = pathParts.indexOf('blob');
            
            if (treeIndex !== -1) {
                namespace = pathParts.slice(0, treeIndex - 1).join('/') || pathParts[0];
                project = pathParts[treeIndex - 1] || pathParts[1];
                type = 'tree';
                branch = pathParts[treeIndex + 1] || 'main';
                path = pathParts.slice(treeIndex + 2).join('/');
            } else if (blobIndex !== -1) {
                namespace = pathParts.slice(0, blobIndex - 1).join('/') || pathParts[0];
                project = pathParts[blobIndex - 1] || pathParts[1];
                type = 'blob';
                branch = pathParts[blobIndex + 1] || 'main';
                path = pathParts.slice(blobIndex + 2).join('/');
            }
        }

        const projectId = encodeURIComponent(`${namespace}/${project}`);

        return { 
            owner: namespace, 
            repo: project, 
            projectId,
            branch, 
            path, 
            type 
        };
    }

    async fetchContents(projectId, path, branch) {
        // GitLab uses different endpoints for files vs directories
        // For directories, we use the repository tree API
        const encodedPath = encodeURIComponent(path);
        const url = path 
            ? `${this.apiBase}/projects/${projectId}/repository/tree?ref=${branch}&path=${encodedPath}&per_page=100`
            : `${this.apiBase}/projects/${projectId}/repository/tree?ref=${branch}&per_page=100`;
        
        const response = await fetch(url, {
            headers: this.getHeaders(),
            signal: this.abortController?.signal
        });

        this.rateLimit.remaining = response.headers.get('RateLimit-Remaining');
        this.rateLimit.limit = response.headers.get('RateLimit-Limit');
        this.updateRateLimitDisplay();

        if (!response.ok) {
            if (response.status === 404) {
                throw new Error('Project, branch, or path not found. Please check the URL.');
            } else if (response.status === 401) {
                throw new Error('Access denied. You may need a GitLab token for this project.');
            } else if (response.status === 429) {
                throw new Error('API rate limit exceeded. Please try again later or add a token.');
            }
            throw new Error(`GitLab API error: ${response.status} ${response.statusText}`);
        }

        return response.json();
    }

    async fetchFileContent(projectId, path, branch) {
        const encodedPath = encodeURIComponent(path);
        const url = `${this.apiBase}/projects/${projectId}/repository/files/${encodedPath}?ref=${branch}`;
        
        const response = await fetch(url, {
            headers: this.getHeaders(),
            signal: this.abortController?.signal
        });

        if (!response.ok) {
            throw new Error(`Failed to fetch file: ${response.status}`);
        }

        return response.json();
    }

    async fetchRawFile(projectId, path, branch) {
        const encodedPath = encodeURIComponent(path);
        const url = `${this.apiBase}/projects/${projectId}/repository/files/${encodedPath}/raw?ref=${branch}`;
        
        const response = await fetch(url, {
            headers: this.getHeaders(),
            signal: this.abortController?.signal
        });

        if (!response.ok) {
            throw new Error(`Failed to fetch raw file: ${response.status}`);
        }

        return response.blob();
    }

    async downloadSingleFile(parsed, filename) {
        const { projectId, path, branch } = parsed;
        
        const blob = await this.fetchRawFile(projectId, path, branch);
        const name = filename || path.split('/').pop();
        
        saveAs(blob, name);
        return { name, size: blob.size };
    }

    async fetchAllFiles(projectId, branch, path = '', basePath = '') {
        const contents = await this.fetchContents(projectId, path, branch);
        let files = [];

        for (const item of contents) {
            if (this.abortController?.signal.aborted) {
                throw new Error('Download cancelled');
            }

            const relativePath = basePath ? `${basePath}/${item.name}` : item.name;
            const fullPath = path ? `${path}/${item.name}` : item.name;

            if (item.type === 'blob') {
                files.push({ 
                    name: item.name, 
                    path: fullPath, 
                    relativePath,
                    type: 'file'
                });
            } else if (item.type === 'tree') {
                const subFiles = await this.fetchAllFiles(projectId, branch, fullPath, relativePath);
                files = files.concat(subFiles);
            }
        }

        return files;
    }

    async downloadFolder(parsed, folderName) {
        const { projectId, path, branch, repo } = parsed;
        this.downloadedFiles = 0;
        
        this.updateProgress('Scanning folder structure...', 0);
        const files = await this.fetchAllFiles(projectId, branch, path);
        
        this.totalFiles = files.length;
        
        if (this.totalFiles === 0) {
            throw new Error('No files found in this folder.');
        }

        this.updateProgress(`Found ${this.totalFiles} files. Starting download...`, 5);

        const zip = new JSZip();
        const rootFolder = folderName || path.split('/').pop() || repo;

        for (const file of files) {
            if (this.abortController?.signal.aborted) {
                throw new Error('Download cancelled');
            }

            try {
                const content = await this.fetchRawFile(projectId, file.path, branch);
                const arrayBuffer = await content.arrayBuffer();

                if (arrayBuffer) {
                    zip.file(`${rootFolder}/${file.relativePath}`, arrayBuffer, { binary: true });
                }

                this.downloadedFiles++;
                const progress = Math.round((this.downloadedFiles / this.totalFiles) * 90) + 5;
                this.updateProgress(
                    `Downloading files...`,
                    progress,
                    `${this.downloadedFiles}/${this.totalFiles} files processed`
                );
            } catch (error) {
                console.warn(`Failed to download: ${file.relativePath}`, error);
            }
        }

        this.updateProgress('Generating ZIP file...', 95);
        const zipBlob = await zip.generateAsync({ 
            type: 'blob',
            compression: 'DEFLATE',
            compressionOptions: { level: 6 }
        });

        this.updateProgress('Complete!', 100);
        saveAs(zipBlob, `${rootFolder}.zip`);

        return { 
            name: `${rootFolder}.zip`, 
            filesCount: this.downloadedFiles,
            size: zipBlob.size 
        };
    }
}

// ===== Provider Factory =====
class ProviderFactory {
    static detectProvider(url) {
        try {
            const urlObj = new URL(url);
            const hostname = urlObj.hostname.toLowerCase();

            if (hostname === 'github.com') {
                return { type: 'github', provider: new GitHubProvider() };
            } else if (hostname.includes('gitlab') || hostname === 'gitlab.com') {
                return { type: 'gitlab', provider: new GitLabProvider(hostname) };
            } else {
                // Try GitLab for self-hosted instances (common pattern)
                // Could also be a self-hosted GitHub Enterprise, but GitLab is more common
                return { type: 'gitlab', provider: new GitLabProvider(hostname) };
            }
        } catch (error) {
            throw new Error('Please enter a valid URL');
        }
    }
}

// ===== UI Controller =====
class UIController {
    constructor() {
        this.currentProvider = null;
        this.initElements();
        this.bindEvents();
    }

    initElements() {
        this.urlInput = document.getElementById('github-url');
        this.tokenInput = document.getElementById('github-token');
        this.rememberTokenCheckbox = document.getElementById('remember-token');
        this.clearTokenBtn = document.getElementById('clear-token-btn');
        this.downloadBtn = document.getElementById('download-btn');
        this.pasteBtn = document.getElementById('paste-btn');
        this.progressSection = document.getElementById('progress-section');
        this.errorSection = document.getElementById('error-section');
        this.errorMessage = document.getElementById('error-message');
        this.successSection = document.getElementById('success-section');
        this.successMessage = document.getElementById('success-message');

        // Load saved token on init
        const savedToken = loadSavedToken();
        if (savedToken) {
            this.tokenInput.value = savedToken;
            this.rememberTokenCheckbox.checked = true;
        }
        this.updateClearTokenVisibility();
    }

    bindEvents() {
        this.downloadBtn.addEventListener('click', () => this.handleDownload());
        this.pasteBtn.addEventListener('click', () => this.handlePaste());
        this.clearTokenBtn.addEventListener('click', () => this.handleClearToken());
        this.urlInput.addEventListener('keypress', (e) => {
            if (e.key === 'Enter') this.handleDownload();
        });
        
        this.urlInput.addEventListener('input', () => {
            this.hideMessages();
        });

        this.rememberTokenCheckbox.addEventListener('change', () => {
            if (!this.rememberTokenCheckbox.checked) {
                saveToken(null);
                this.updateClearTokenVisibility();
            }
        });
    }

    handleClearToken() {
        this.tokenInput.value = '';
        saveToken(null);
        this.rememberTokenCheckbox.checked = false;
        this.updateClearTokenVisibility();
        this.tokenInput.focus();
    }

    updateClearTokenVisibility() {
        const hasSavedToken = !!loadSavedToken();
        this.clearTokenBtn.style.display = hasSavedToken ? 'inline-flex' : 'none';
    }

    maybeSaveToken() {
        const token = this.tokenInput.value?.trim();
        if (this.rememberTokenCheckbox.checked && token) {
            saveToken(token);
            this.updateClearTokenVisibility();
        } else if (!this.rememberTokenCheckbox.checked) {
            saveToken(null);
            this.updateClearTokenVisibility();
        }
    }

    async handlePaste() {
        try {
            const text = await navigator.clipboard.readText();
            this.urlInput.value = text;
            this.urlInput.focus();
            this.hideMessages();
        } catch (error) {
            console.error('Failed to read clipboard:', error);
        }
    }

    async handleDownload() {
        const url = this.urlInput.value.trim();
        
        if (!url) {
            this.showError('Please enter a GitHub or GitLab URL');
            return;
        }

        this.hideMessages();
        this.setLoading(true);

        try {
            // Detect provider based on URL
            const { type, provider } = ProviderFactory.detectProvider(url);
            this.currentProvider = provider;
            this.currentProvider.abortController = new AbortController();
            
            // Set token if provided
            this.currentProvider.setToken(this.tokenInput.value);

            // Parse URL
            const parsed = this.currentProvider.parseUrl(url);
            
            let result;
            if (parsed.type === 'blob') {
                // Single file download
                this.currentProvider.updateProgress('Downloading file...', 50);
                const filename = parsed.path.split('/').pop();
                
                if (type === 'github') {
                    result = await this.currentProvider.downloadSingleFile(
                        parsed.owner, parsed.repo, parsed.path, parsed.branch, filename
                    );
                } else {
                    result = await this.currentProvider.downloadSingleFile(parsed, filename);
                }
                this.showSuccess(`Downloaded from ${provider.name}: ${result.name}`);
                this.maybeSaveToken();
            } else {
                // Folder download
                if (type === 'github') {
                    result = await this.currentProvider.downloadFolder(
                        parsed.owner, parsed.repo, parsed.path, parsed.branch
                    );
                } else {
                    result = await this.currentProvider.downloadFolder(parsed);
                }
                this.showSuccess(
                    `Downloaded ${result.filesCount} files from ${provider.name} as ${result.name} (${this.formatFileSize(result.size)})`
                );
                this.maybeSaveToken();
            }
        } catch (error) {
            if (error.message !== 'Download cancelled') {
                this.showError(error.message);
            }
        } finally {
            this.setLoading(false);
        }
    }

    setLoading(loading) {
        this.downloadBtn.classList.toggle('loading', loading);
        this.downloadBtn.disabled = loading;
        
        if (!loading) {
            setTimeout(() => {
                this.progressSection.classList.remove('visible');
            }, 2000);
        }
    }

    showError(message) {
        this.errorSection.classList.add('visible');
        this.errorMessage.textContent = message;
        this.successSection.classList.remove('visible');
        this.progressSection.classList.remove('visible');
    }

    showSuccess(message) {
        this.successSection.classList.add('visible');
        this.successMessage.textContent = message;
        this.errorSection.classList.remove('visible');
    }

    hideMessages() {
        this.errorSection.classList.remove('visible');
        this.successSection.classList.remove('visible');
    }

    formatFileSize(bytes) {
        if (bytes === 0) return '0 Bytes';
        const k = 1024;
        const sizes = ['Bytes', 'KB', 'MB', 'GB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
    }
}

// Initialize when DOM is ready
document.addEventListener('DOMContentLoaded', () => {
    new UIController();
});
