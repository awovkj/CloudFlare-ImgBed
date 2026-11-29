const SENSITIVE_METADATA_KEYS = [
  'S3AccessKeyId',
  'S3SecretAccessKey',
  'TgBotToken',
  'DiscordBotToken',
  'HfToken',
  'WebDAVUsername',
  'WebDAVPassword',
  'WebDAVHeaders',
];

const CONFIG_DERIVED_METADATA_KEYS = [
  // HfObjectRepo/HfObjectPrivate are immutable object identity, not credential/config copies.
  'S3Location',
  'S3Endpoint',
  'S3PathStyle',
  'S3Region',
  'S3BucketName',
  'S3CdnFileUrl',
  'TgChatId',
  'TgProxyUrl',
  'DiscordChannelId',
  'DiscordProxyUrl',
  'HfRepo',
  'HfIsPrivate',
  'HfFileUrl',
  'WebDAVBaseUrl',
  'WebDAVPublicBaseUrl',
  'WebDAVPublicUrl',
];

export function stripSensitiveMetadata(metadata = {}) {
  if (!metadata || typeof metadata !== 'object') {
    return metadata;
  }

  const stripped = { ...metadata };
  return stripSensitiveMetadataInPlace(stripped);
}

export function stripSensitiveMetadataInPlace(metadata = {}) {
  if (!metadata || typeof metadata !== 'object') {
    return metadata;
  }

  for (const key of SENSITIVE_METADATA_KEYS) {
    delete metadata[key];
  }

  const record = /** @type {Record<string, any>} */ (metadata);
  if (record.WebDAVBaseUrl) {
    const safeBaseUrl = stripUrlUserinfo(record.WebDAVBaseUrl);
    if (safeBaseUrl) {
      record.WebDAVBaseUrl = safeBaseUrl;
    } else {
      delete record.WebDAVBaseUrl;
    }
  }

  return metadata;
}

export function stripConfigDerivedMetadata(metadata = {}) {
  if (!metadata || typeof metadata !== 'object') {
    return metadata;
  }

  const stripped = { ...metadata };
  return stripConfigDerivedMetadataInPlace(stripped);
}

export function stripConfigDerivedMetadataInPlace(metadata = {}) {
  if (!metadata || typeof metadata !== 'object') {
    return metadata;
  }

  for (const key of CONFIG_DERIVED_METADATA_KEYS) {
    delete metadata[key];
  }

  return metadata;
}

export function requiresPersistedMetadataCleanup(metadata = {}) {
  if (!metadata || typeof metadata !== 'object') {
    return false;
  }

  return SENSITIVE_METADATA_KEYS.some(key => key in metadata)
    || CONFIG_DERIVED_METADATA_KEYS.some(key => key in metadata);
}

export function cleanPersistedMetadata(metadata = {}) {
  if (!metadata || typeof metadata !== 'object') {
    return metadata;
  }

  const cleaned = { ...metadata };
  return cleanPersistedMetadataInPlace(cleaned);
}

export function cleanPersistedMetadataInPlace(metadata = {}) {
  stripSensitiveMetadataInPlace(metadata);
  stripConfigDerivedMetadataInPlace(metadata);
  return metadata;
}

function stripUrlUserinfo(value) {
  try {
    const url = new URL(value);
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return '';
  }
}
