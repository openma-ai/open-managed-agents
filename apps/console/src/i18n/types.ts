/**
 * Supported locales for the console UI.
 * Currently only English (default) and Simplified Chinese are implemented.
 * Add new locales here and create corresponding dictionary files.
 */
export type Locale = "en" | "zh-CN";

/**
 * All translatable message keys used across the console.
 * Organized by component/feature area for maintainability.
 */
export interface Messages {
  // Common / shared
  common: {
    createdPresets: {
      "any": string;
      "today": string;
      "last-hour": string;
      "last-day": string;
      "last-7d": string;
      "last-30d": string;
      "custom": string;
    };
    from: string;
    to: string;

    selectAll: string;
    selectRow: string;

    loading: string;
    cancel: string;
    create: string;
    edit: string;
    save: string;
    saveChanges: string;
    saving: string;
    creating: string;
    rename: string;
    reset: string;
    delete: string;
    archive: string;
    unarchive: string;
    actions: string;
    search: string;
    status: string;
    name: string;
    description: string;
    created: string;
    id: string;
    model: string;
    active: string;
    archived: string;
    all: string;
    idle: string;
    running: string;
    terminated: string;
    rescheduling: string;
    copied: string;
    viewAll: string;
    nothingHereYet: string;
    loadingMore: string;
    columns: string;
    visibleColumns: string;
    nameRequired: string;
  };

  // Sidebar navigation
  nav: {
    budget: string;
    overview: string;
    managedAgents: string;
    dashboard: string;
    agents: string;
    sessions: string;
    deployments: string;
    files: string;
    evals: string;
    evalRuns: string;
    evalBenchmarks: string;
    infrastructure: string;
    environments: string;
    credentialVaults: string;
    configuration: string;
    skills: string;
    memoryStores: string;
    modelCards: string;
    apiKeys: string;
    localRuntimes: string;
    integrations: string;
    loops: string;
    bonds: string;
  };

  // Login page
  budget: {
    title: string;
    subtitle: string;
    byModel: string;
    bySession: string;
    noSpend: string;
    loadMore: string;
  };

  login: {
    welcomeBack: string;
    createAccount: string;
    signInWithEmailCode: string;
    verifyEmail: string;
    enterCode: string;
    resetPassword: string;
    resetYourPassword: string;
    signInToWorkspace: string;
    getStarted: string;
    sendCodeToEmail: string;
    codeSentTo: string;
    sendResetCode: string;
    enterCodeSent: string;
    email: string;
    password: string;
    newPassword: string;
    verificationCode: string;
    yourName: string;
    minChars: string;
    continueWithGoogle: string;
    or: string;
    signIn: string;
    signUp: string;
    sendCode: string;
    sendResetCodeBtn: string;
    verify: string;
    forgotPassword: string;
    noAccount: string;
    haveAccount: string;
    rememberPassword: string;
    didntReceiveCode: string;
    resend: string;
    goBack: string;
    passwordResetSuccess: string;
    authFailed: string;
    botChallengeTimeout: string;
  };

  // Dashboard
  dashboard: {
    getStarted: string;
    handPlatformToAgent: string;
    installCli: string;
    installCliDesc: string;
    installCliGlobalHint: string;
    installCliNpxPrefix: string;
    mintApiKey: string;
    mintApiKeyDesc: string;
    apiKeyEnvHint: string;
    generateApiKey: string;
    handItReins: string;
    handItReinsDesc: string;
    copyAgentPrompt: string;
    previewPrompt: string;
    hidePrompt: string;
    recentSessions: string;
    noSessionsYet: string;
    visitSessionsPage: string;
    title: string;
    agent: string;
    untitled: string;
  };

  // Command palette
  command: {
    title: string;
    description: string;
    jumpTo: string;
    noMatches: string;
  };

  // User profile menu
  profile: {
    accountMenu: string;
    documentation: string;
    theme: string;
    light: string;
    dark: string;
    system: string;
    signOut: string;
    switchWorkspace: string;
    createWorkspace: string;
    createWorkspaceDesc: string;
    workspaceName: string;
    workspacePlaceholder: string;
    creating: string;
  };

  // Agents list
  agents: {
    newAgent: string;
    editAgent: string;
    newAgentTitle: string;
    editAgentTitle: string;
    createAgent: string;
    editingVersion: string;
    confirmUpdateTitle: string;
    confirmUpdateSubtitle: string;
    confirmSave: string;
    backToEdit: string;
    currentVersionBadge: string;
    searchAgents: string;
    noMatchingAgents: string;
    noAgentsYet: string;
    createFirstAgent: string;
    getStartedGuide: string;
    tryDifferentSearch: string;
    archiveAgent: string;
    deleteAgent: string;
    confirmDelete: string;
  };

  // Sessions list
  sessions: {
    subtitle: string;
    createSession: string;
    findSession: string;
    deployment: string;
    noDeployments: string;
    noActive: string;
    activeEmptyBody: string;
    showAll: string;
    tokensInOut: string;
    costHint: string;
    idle: string;
    running: string;
    rescheduling: string;
    terminated: string;

    newSession: string;
    searchSessions: string;
    noMatchingSessions: string;
    noSessionsYet: string;
    editTitle: string;
    tokensInput: string;
    tokensOutput: string;
    tokensCacheRead: string;
    tokensCacheWrite: string;
    budgetCost: string;
    budgetCap: string;
    budgetUnpriced: string;
    budgetNone: string;
    budgetEdit: string;
    budgetRemove: string;
    budgetInvalid: string;
    untitledSession: string;
    sessionTitle: string;
  };

  // Vaults list
  vaults: {
    newVault: string;
    searchVaults: string;
    noMatchingVaults: string;
    noVaultsYet: string;
    renameVault: string;
    editCredential: string;
    displayName: string;
    newToken: string;
    newTokenOptional: string;
    leaveBlankKeepToken: string;
    oauthEditHint: string;
  };

  // Environments list
  environments: {
    subtitle: string;
    createEnvironment: string;
    scope: string;
    updatedAt: string;
    archivedAt: string;
    type: string;

    newEnvironment: string;
    searchEnvironments: string;
    noMatchingEnvironments: string;
    noEnvironmentsYet: string;
  };

  // Files list
  files: {
    uploadFile: string;
    searchFiles: string;
    noMatchingFiles: string;
    noFilesYet: string;
  };

  // Skills list
  skills: {
    newSkill: string;
    searchSkills: string;
    noMatchingSkills: string;
    noSkillsYet: string;
  };

  // Model cards list
  modelCards: {
    pricing: string;
    pricingHint: string;
    priceInput: string;
    priceOutput: string;
    priceCacheRead: string;
    priceCacheWrite: string;
    pricingRequired: string;
    pricingInvalid: string;
    newModelCard: string;
    searchModelCards: string;
    noMatchingModelCards: string;
    noModelCardsYet: string;
  };

  // API keys list
  apiKeys: {
    newApiKey: string;
    noApiKeysYet: string;
    revokeKey: string;
    confirmRevoke: string;
    untitledKey: string;
  };

  // Eval runs
  evals: {
    viewRuns: string;
    caseSaved: string;
    newEvalRun: string;
    searchEvalRuns: string;
    noMatchingEvalRuns: string;
    noEvalRunsYet: string;
    kind: string;
    kindHarbor: string;
    kindMessages: string;
    benchmark: string;
    allBenchmarks: string;
    mode: string;
    modeAgent: string;
    modeOracle: string;
    oracleHarborOnly: string;
    agent: string;
    environment: string;
    selectEnvironment: string;
    environmentRequired: string;
    progress: string;
    score: string;
    started: string;
    ended: string;
    duration: string;
    tasks: string;
    trials: string;
    failedSuffix: string;
    statusPending: string;
    statusRunning: string;
    statusCompleted: string;
    statusFailed: string;
    statusCancelled: string;
    cancelRun: string;
    confirmCancelRun: string;
    confirmDeleteRun: string;
    noEvalRunsHint: string;
    tryClearingFilter: string;
    newRunTitle: string;
    newRunSubtitle: string;
    selectBenchmark: string;
    noBenchmarksForRun: string;
    selectAgent: string;
    agentRequired: string;
    oracleHint: string;
    caseSubset: string;
    caseSubsetHint: string;
    notRunnable: string;
    trialsLabel: string;
    concurrencyLabel: string;
    invalidNumbers: string;
    startRun: string;
    starting: string;
    runNotFound: string;
    runError: string;
    submitted: string;
    task: string;
    pass: string;
    meanReward: string;
    imageAlias: string;
    phase: string;
    reward: string;
    rewards: string;
    agentTimedOut: string;
    exitCode: string;
    error: string;
    session: string;
    messageIndex: string;
    trajectory: string;
    verifierOutput: string;
    firstMessage: string;
    setupScript: string;
    noTrials: string;
    newBenchmark: string;
    newBenchmarkSubtitle: string;
    importBenchmark: string;
    importBenchmarkSubtitle: string;
    noBenchmarksYet: string;
    noBenchmarksHint: string;
    kindMessagesHint: string;
    create: string;
    creating: string;
    save: string;
    saving: string;
    source: string;
    sourceNone: string;
    runnable: string;
    updated: string;
    sourceBuiltin: string;
    sourceRegistry: string;
    sourceUpload: string;
    benchmarkName: string;
    benchmarkNameOptional: string;
    benchmarkNameHint: string;
    nameRequired: string;
    builtinBenchmark: string;
    selectBuiltin: string;
    noBuiltins: string;
    registryName: string;
    registryVersion: string;
    registryUrl: string;
    registryUrlHint: string;
    caseNames: string;
    caseNamesHint: string;
    archive: string;
    archiveHint: string;
    uploading: string;
    importing: string;
    import: string;
    confirmDeleteBenchmark: string;
    benchmarkNotFound: string;
    rename: string;
    renameBenchmark: string;
    conflict: string;
    run: string;
    cases: string;
    caseName: string;
    caseNameHint: string;
    invalidCaseName: string;
    noCasesYet: string;
    addCase: string;
    add: string;
    adding: string;
    editCase: string;
    viewCase: string;
    confirmDeleteCase: string;
    caseNotFound: string;
    messages: string;
    messageCount: string;
    messageN: string;
    addMessage: string;
    removeMessage: string;
    moveUp: string;
    moveDown: string;
    messagesRequired: string;
    rewardType: string;
    rewardSpec: string;
    rewardSpecHint: string;
    invalidJson: string;
    rewardMustBeObject: string;
    noReward: string;
    setupScriptLabel: string;
    setupScriptHint: string;
    setupFiles: string;
    filePath: string;
    fileContent: string;
    addFile: string;
    removeFile: string;
    timeoutMs: string;
    invalidTimeout: string;
    image: string;
    noAliasWarning: string;
    supported: string;
    unsupported: string;
    timeouts: string;
    resources: string;
    hasSolution: string;
    yes: string;
    no: string;
    instruction: string;
    files: string;
    size: string;
    executable: string;
    sourceGit: string;
    gitUrl: string;
    gitUrlHint: string;
    gitRef: string;
    gitRefHint: string;
    gitRefDefault: string;
    gitRefDefaultBranch: string;
    gitRefDefaultBadge: string;
    gitRefSearch: string;
    gitRefUse: string;
    gitRefBranches: string;
    gitRefTags: string;
    gitRefNeedUrl: string;
    gitRefLoading: string;
    gitRefNone: string;
    gitRefTruncated: string;
    gitPath: string;
    gitPathHint: string;
    ref: string;
    path: string;
    pinnedCommits: string;
    revision: string;
    revisionN: string;
    revisions: string;
    latestRevision: string;
    viewingRevision: string;
    digest: string;
    created: string;
    syncFromSource: string;
    syncTitle: string;
    syncHint: string;
    syncUploadHint: string;
    syncRefHint: string;
    sync: string;
    syncing: string;
    syncNoChanges: string;
    syncCreated: string;
    viewingOldRevision: string;
    viewLatest: string;
    harborReadOnly: string;
    noCasesInRevision: string;
  };

  // Memory stores
  memory: {
    newMemoryStore: string;
    searchMemoryStores: string;
    noMatchingMemoryStores: string;
    noMemoryStoresYet: string;
    mountPathHint: string;
    settingsArchiveHint: string;
  };

  // Runtimes
  runtimes: {
    connectRuntime: string;
    searchRuntimes: string;
    noMatchingRuntimes: string;
    noRuntimesYet: string;
  };

  // Deployments: list, create form and detail
  deployments: {
    newDeployment: string;
    searchAgents: string;
    noAgents: string;
    searchEnvironments: string;
    noEnvironments: string;
    upload: string;
    fileId: string;
    dropFile: string;
    chooseFile: string;
    uploading: string;
    uploadFailed: string;
    cloud: string;
    organization: string;
    account: string;

    invalidCron: string;
    meridiem: string;
    am: string;
    pm: string;
    repositoryMountPlaceholder: string;
    fileMountPlaceholder: string;
    loadFailed: string;
    retry: string;

    subtitle: string;
    createDeployment: string;
    searchPlaceholder: string;
    createdBy: string;
    anyone: string;
    agent: string;
    status: string;
    active: string;
    paused: string;
    archived: string;
    all: string;
    trigger: string;
    manual: string;
    schedule: string;
    emptyTitle: string;
    emptyBody: string;
    noMatching: string;
    tryDifferentFilters: string;
    runNow: string;
    runStarted: string;
    pause: string;
    resume: string;
    archive: string;
    confirmArchive: string;

    newSubtitle: string;
    general: string;
    generalHint: string;
    name: string;
    namePlaceholder: string;
    selectAgent: string;
    manageAgents: string;
    environment: string;
    selectEnvironment: string;
    manageEnvironments: string;
    initialMessage: string;
    initialMessagePlaceholder: string;
    initialMessageHint: string;
    optional: string;
    budget: string;
    budgetHint: string;
    budgetInvalid: string;
    triggerHint: string;
    manualHint: string;
    frequency: string;
    frequencies: {
      every_minute: string;
      hourly: string;
      daily: string;
      weekdays: string;
      weekly: string;
      custom: string;
    };
    timezone: string;
    at: string;
    atMinute: string;
    day: string;
    weekdayNames: string[];
    invalidTime: string;
    editCron: string;
    cronExpression: string;
    cronHint: string;
    nextRuns: string;
    nextRunsHint: string;
    noUpcomingRuns: string;
    resources: string;
    resourcesHint: string;
    vaults: string;
    addVault: string;
    manageVaults: string;
    searchVaults: string;
    noVaults: string;
    removeVault: string;
    sessionResources: string;
    sessionResourcesHint: string;
    addResource: string;
    githubRepository: string;
    file: string;
    memoryStore: string;
    removeResource: string;
    repositoryUrl: string;
    authorizationToken: string;
    checkout: string;
    checkoutNone: string;
    checkoutBranch: string;
    checkoutCommit: string;
    branchName: string;
    commitSha: string;
    mountPath: string;
    selectFile: string;
    manageFiles: string;
    noFiles: string;
    selectMemoryStore: string;
    manageMemoryStores: string;
    access: string;
    readWrite: string;
    readOnly: string;
    instructions: string;
    instructionsPlaceholder: string;
    required: string;
    unsavedTitle: string;
    unsavedBody: string;
    stay: string;
    leave: string;

    notFound: string;
    archivedNotice: string;
    pausedManually: string;
    pausedByError: string;
    properties: string;
    agentVersion: string;
    created: string;
    updated: string;
    lastRun: string;
    upcomingRuns: string;
    none: string;
    runs: string;
    runsEmpty: string;
    runsHint: string;
    run: string;
    session: string;
    result: string;
    runSucceeded: string;
    runFailed: string;
    loadMore: string;
  };

  // Matter: Loops (automations) and Bonds (linked apps)
  matter: {
    notConfigured: string;
    loadFailed: string;
    choose: string;
    enable: string;
    disable: string;
    runNow: string;
    runStarted: string;
    running: string;
    starting: string;
    stopped: string;
    error: string;
    disabled: string;
    lastError: string;
    back: string;
    providers: { feishu: string; gitlab: string; slack: string };
    loops: {
      newLoop: string;
      empty: string;
      emptyBody: string;
      template: string;
      bond: string;
      agent: string;
      newTitle: string;
      editTitle: string;
      confirmDelete: string;
      pickBondFirst: string;
      noResources: string;
      noBond: string;
      mine: string;
      templatesTitle: string;
      use: string;
      enabledLabel: string;
      sectionBondHint: string;
      sectionSession: string;
      sectionTrigger: string;
      sectionTriggerHint: string;
      sectionSessionHint: string;
      environment: string;
      environmentDefault: string;
      environmentHint: string;
      vaults: string;
      vaultsHint: string;
      noVaults: string;
      sectionOptions: string;
      sectionOptionsHint: string;
      notFound: string;
      saved: string;
      searchTemplates: string;
      noTemplates: string;
      suggested: string;
      searchLoops: string;
      noMatch: string;
      viewAllTemplates: string;
      all: string;
    };
    bonds: {
      linkApp: string;
      linkFeishu: string;
      linkGitLab: string;
      linkSlack: string;
      empty: string;
      emptyBody: string;
      app: string;
      provider: string;
      loops: string;
      connected: string;
      setupNeeded: string;
      setupReady: string;
      setupFixes: string;
      setupUnknown: string;
      linkScopes: string;
      linkEvents: string;
      linkBot: string;
      linkPublish: string;
      usedBy: string;
      noLoops: string;
      inUse: string;
      confirmDelete: string;
      scan: string;
      showQr: string;
      openInFeishu: string;
      waiting: string;
      expired: string;
      denied: string;
      linkFailed: string;
      gitlabUrl: string;
      gitlabToken: string;
      otherInstance: string;
      link: string;
      webhookHint: string;
      webhookUrl: string;
      webhookSecret: string;
      done: string;
      sectionInfo: string;
      sectionSetup: string;
      sectionSetupHint: string;
      gitlabHint: string;
      gitlabModeCreate: string;
      gitlabModePaste: string;
      gitlabBotHint: string;
      gitlabProject: string;
      gitlabPreset: string;
      gitlabPresetRead: string;
      gitlabPresetComment: string;
      gitlabExpires: string;
      gitlabUserToken: string;
      slackLinked: string;
      slackSocketOn: string;
      slackRequestUrlHint: string;
      slackIngressHint: string;
      slackAppToken: string;
      slackSigningSecret: string;
      slackBotToken: string;
      slackHint: string;
      createBot: string;
      replaceToken: string;
      replace: string;
      tokenReplaced: string;
      feishuModeScan: string;
      feishuModeExisting: string;
      feishuExistingHint: string;
      feishuAppId: string;
      feishuAppSecret: string;
      feishuBrand: string;
      brandFeishu: string;
      brandLark: string;
      replaceSecret: string;
      secretReplaced: string;
      notFound: string;
      detail: {
        appId: string;
        baseUrl: string;
        username: string;
        webhookUrl: string;
        tokenScopes: string;
        tokenExpiresAt: string;
        teamId: string;
        botUserId: string;
        requestUrl: string;
        socketMode: string;
      };
    };
    /** Template names and descriptions, by template id. */
    templates: Record<string, { name: string; description: string }>;
    /** Config field labels, by field key. */
    fields: Record<string, { title: string; description?: string }>;
    /** Enum option labels, by value. */
    options: Record<string, string>;
    /** The label of `freshness: "thread"`. */
    freshnessThread: string;
    /** Loop configuration problems by code; {field}, {max}, {min}, {options}, {timezone}, {id}, {expected} are filled in. */
    issues: {
      required: string;
      type: string;
      max_length: string;
      min_items: string;
      enum: string;
      schedule_fields: string;
      schedule_invalid: string;
      timezone_unknown: string;
      not_found: string;
      /** Appended when the problem is in one entry of a list: {item} is its position. */
      item: string;
    };
    issueTypes: { string: string; boolean: string; list: string };
  };
}
