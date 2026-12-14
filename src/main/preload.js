const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('zeroPOD', {
  connections: {
    list: () => ipcRenderer.invoke('connections:list'),
    login: (serviceId) => ipcRenderer.invoke('connections:login', serviceId),
    test: (serviceId) => ipcRenderer.invoke('connections:test', serviceId),
    preflight: () => ipcRenderer.invoke('connections:preflight'),
    logout: (serviceId) => ipcRenderer.invoke('connections:logout', serviceId)
  },
  pod: { rules: () => ipcRenderer.invoke('pod:rules') },
  promptSettings: {
    get: () => ipcRenderer.invoke('prompt-settings:get'),
    save: (payload) => ipcRenderer.invoke('prompt-settings:save', payload),
    reset: () => ipcRenderer.invoke('prompt-settings:reset'),
    pasteClipboard: () => ipcRenderer.invoke('prompt-settings:paste-clipboard')
  },
  projects: {
    list: () => ipcRenderer.invoke('projects:list'),
    archived: () => ipcRenderer.invoke('projects:archived'),
    get: (projectId) => ipcRenderer.invoke('projects:get', projectId),
    duplicates: (sourceUrl) => ipcRenderer.invoke('projects:duplicates', sourceUrl),
    archive: (projectId) => ipcRenderer.invoke('projects:archive', projectId),
    restore: (projectId) => ipcRenderer.invoke('projects:restore', projectId),
    delete: (projectId) => ipcRenderer.invoke('projects:delete', projectId),
    clearAll: (payload) => ipcRenderer.invoke('projects:clear-all', payload)
  },
  workspace: {
    backup: () => ipcRenderer.invoke('workspace:backup'),
    restore: () => ipcRenderer.invoke('workspace:restore'),
    health: () => ipcRenderer.invoke('workspace:health'),
    diagnostics: () => ipcRenderer.invoke('workspace:diagnostics')
  },
  generation: {
    start: (payload) => ipcRenderer.invoke('generation:start', payload),
    newChat: () => ipcRenderer.invoke('generation:new-chat')
  },
  workflow: {
    forceStop: (projectId) => ipcRenderer.invoke('workflow:force-stop', projectId)
  },
  review: {
    reject: (payload) => ipcRenderer.invoke('review:reject', payload),
    pass: (payload) => ipcRenderer.invoke('review:pass', payload)
  },
  metadata: {
    generate: (projectId) => ipcRenderer.invoke('metadata:generate', projectId),
    save: (payload) => ipcRenderer.invoke('metadata:save', payload)
  },
  quality: { check: (projectId) => ipcRenderer.invoke('quality:check', projectId) },
  vectorizer: { start: (projectId) => ipcRenderer.invoke('vectorizer:start', projectId) },
  export: { png: (projectId) => ipcRenderer.invoke('export:png', projectId) },
  redbubble: {
    prepare: (projectId) => ipcRenderer.invoke('redbubble:prepare', projectId),
    publish: (projectId) => ipcRenderer.invoke('redbubble:publish', projectId),
    dailyUsage: () => ipcRenderer.invoke('redbubble:daily-usage'),
    publishStats: () => ipcRenderer.invoke('redbubble:publish-ledger-stats'),
    checkUploadLimit: () => ipcRenderer.invoke('redbubble:check-upload-limit'),
    limitCheckSettings: () => ipcRenderer.invoke('redbubble:limit-check-settings'),
    updateLimitCheckSettings: (patch) => ipcRenderer.invoke('redbubble:update-limit-check-settings', patch)
  },
  spreadshirt: {
    login: () => ipcRenderer.invoke('spreadshirt:login'),
    test: () => ipcRenderer.invoke('spreadshirt:test'),
    open: () => ipcRenderer.invoke('spreadshirt:open'),
    markProject: (payload) => ipcRenderer.invoke('spreadshirt:mark-project', payload),
    deriveMetadata: (projectId) => ipcRenderer.invoke('spreadshirt:derive-metadata', projectId),
    saveMetadata: (payload) => ipcRenderer.invoke('spreadshirt:save-metadata', payload),
    exportPng: (projectId) => ipcRenderer.invoke('spreadshirt:export-png', projectId),
    check: (projectId) => ipcRenderer.invoke('spreadshirt:check', projectId),
    prepare: (projectId) => ipcRenderer.invoke('spreadshirt:prepare', projectId),
    publish: (projectId) => ipcRenderer.invoke('spreadshirt:publish', projectId),
    usage: () => ipcRenderer.invoke('spreadshirt:usage'),
    settings: () => ipcRenderer.invoke('spreadshirt:settings'),
    updateSettings: (patch) => ipcRenderer.invoke('spreadshirt:update-settings', patch)
  },
  taskWorkload: {
    list: () => ipcRenderer.invoke('task:list'),
    set: rows => ipcRenderer.invoke('task:set', rows),
    start: () => ipcRenderer.invoke('task:start'),
    pause: () => ipcRenderer.invoke('task:pause'),
    stop: () => ipcRenderer.invoke('task:stop'),
    retryRow: index => ipcRenderer.invoke('task:retry-row', index),
    retryRows: indices => ipcRenderer.invoke('task:retry-rows', indices),
    deleteRows: indices => ipcRenderer.invoke('task:delete-rows', indices),
    preview: index => ipcRenderer.invoke('task:preview', index),
    clear: status => ipcRenderer.invoke('task:clear', status),
    openOutputFolder: () => ipcRenderer.invoke('task:open-output-folder'),
    importXlsx: () => ipcRenderer.invoke('task:import-xlsx')
  },
  taskMarcin: {
    list: () => ipcRenderer.invoke('marcin:list'),
    set: rows => ipcRenderer.invoke('marcin:set',rows),
    start: () => ipcRenderer.invoke('marcin:start'),
    pause: () => ipcRenderer.invoke('marcin:pause'),
    stop: () => ipcRenderer.invoke('marcin:stop'),
    retryRows: indices => ipcRenderer.invoke('marcin:retry-rows',indices),
    deleteRows: indices => ipcRenderer.invoke('marcin:delete-rows',indices),
    preview: index => ipcRenderer.invoke('marcin:preview',index),
    clear: status => ipcRenderer.invoke('marcin:clear',status),
    importXlsx: () => ipcRenderer.invoke('marcin:import-xlsx'),
    openOutputFolder: () => ipcRenderer.invoke('marcin:open-output-folder')
  },
  automation: {
    list: () => ipcRenderer.invoke('automation:list'),
    add: (rows) => ipcRenderer.invoke('automation:add', rows),
    update: (payload) => ipcRenderer.invoke('automation:update', payload),
    move: (payload) => ipcRenderer.invoke('automation:move', payload),
    remove: (rowId) => ipcRenderer.invoke('automation:remove', rowId),
    clearCompleted: () => ipcRenderer.invoke('automation:clear-completed'),
    clearFailed: () => ipcRenderer.invoke('automation:clear-failed'),
    start: (options = {}) => ipcRenderer.invoke('automation:start', options),
    setAmazonSeo: (enabled) => ipcRenderer.invoke('automation:amazon-seo', enabled),
    pause: () => ipcRenderer.invoke('automation:pause'),
    stop: () => ipcRenderer.invoke('automation:stop'),
    forceStop: () => ipcRenderer.invoke('automation:force-stop'),
    importCsv: () => ipcRenderer.invoke('automation:import-csv'),
    exportCsv: () => ipcRenderer.invoke('automation:export-csv'),
    importXlsx: () => ipcRenderer.invoke('automation:import-xlsx'),
    exportXlsx: () => ipcRenderer.invoke('automation:export-xlsx')
  },
  automateList: {
    snapshot: () => ipcRenderer.invoke('automate-list:snapshot'),
    importFile: () => ipcRenderer.invoke('automate-list:import-file'),
    start: () => ipcRenderer.invoke('automate-list:start'),
    pause: () => ipcRenderer.invoke('automate-list:pause'),
    stop: () => ipcRenderer.invoke('automate-list:stop'),
    retrySkipped: () => ipcRenderer.invoke('automate-list:retry-skipped'),
    clear: () => ipcRenderer.invoke('automate-list:clear')
  },
  research: {
    list: (filters) => ipcRenderer.invoke('research:list', filters),
    get: (key) => ipcRenderer.invoke('research:get', key),
    marketplaces: () => ipcRenderer.invoke('research:marketplaces'),
    presets: () => ipcRenderer.invoke('research:presets'),
    refreshBestSellers: (payload) => ipcRenderer.invoke('research:refresh-best-sellers', payload),
    importProduct: (payload) => ipcRenderer.invoke('research:import-product', payload),
    save: (payload) => ipcRenderer.invoke('research:save', payload),
    addToAutomation: (keys) => ipcRenderer.invoke('research:add-to-automation', keys),
    openAmazon: (url) => ipcRenderer.invoke('research:open-amazon', url)
  },
  flyingResearch: {
    options: () => ipcRenderer.invoke('flying:options'),
    list: (filters) => ipcRenderer.invoke('flying:list', filters),
    save: (payload) => ipcRenderer.invoke('flying:save', payload),
    login: () => ipcRenderer.invoke('flying:login'),
    test: () => ipcRenderer.invoke('flying:test'),
    open: (tool) => ipcRenderer.invoke('flying:open', tool),
    search: (payload) => ipcRenderer.invoke('flying:search', payload),
    capture: () => ipcRenderer.invoke('flying:capture'),
    nextPage: () => ipcRenderer.invoke('flying:next-page'),
    workflow: (key) => ipcRenderer.invoke('flying:workflow', key),
    spreadshirt: (key) => ipcRenderer.invoke('flying:spreadshirt', key),
    addToAutomation: (payload) => ipcRenderer.invoke('flying:automation', payload),
    openAmazon: (key) => ipcRenderer.invoke('flying:amazon', key)
  },
  sourceImage: {
    resolve: (url) => ipcRenderer.invoke('source-image:resolve', { url })
  },
  storage: {
    usage: () => ipcRenderer.invoke('storage:usage'),
    settings: () => ipcRenderer.invoke('storage:settings'),
    updateSettings: (patch) => ipcRenderer.invoke('storage:update-settings', patch),
    cleanup: (payload) => ipcRenderer.invoke('storage:cleanup', payload),
    clearBrowserCache: () => ipcRenderer.invoke('browser:clear-cache-only'),
    resetHiddenBrowser: () => ipcRenderer.invoke('browser:reset-hidden')
  },
  performance: {
    snapshot: () => ipcRenderer.invoke('performance:snapshot')
  },
  files: {
    chooseReference: () => ipcRenderer.invoke('file:choose-reference'),
    chooseMultipleReferences: () => ipcRenderer.invoke('file:choose-multiple-references')
  }
});
