import { findConfiguredChannel, loadChannelConfig } from './channelConfig.js';
import { stripConfigDerivedMetadata, stripSensitiveMetadata } from './metadataSecurity.js';
import { buildWebDAVUrl } from '../storage/webdavAPI.js';

export async function createMetadataViewContext(db, env) {
  return {
    db,
    env,
    uploadConfig: await loadChannelConfig(db, env, 'metadata view'),
  };
}

export async function buildFileMetadataForManagement(db, env, metadata = {}, viewContext = null) {
  const context = viewContext || await createMetadataViewContext(db, env);
  const view = stripConfigDerivedMetadata(stripSensitiveMetadata(metadata));

  enrichS3Metadata(context, metadata, view);
  enrichHuggingFaceMetadata(context, metadata, view);
  enrichWebDAVMetadata(context, metadata, view);

  return view;
}

export async function serializeFileRecordForManagement(db, env, file, viewContext = null) {
  const [record] = await serializeFileRecordsForManagement(db, env, [file], viewContext);
  return record;
}

export async function serializeFileRecordsForManagement(db, env, files, viewContext = null) {
  const records = Array.isArray(files) ? files : [];
  if (records.length === 0) return [];

  const context = viewContext || await createMetadataViewContext(db, env);
  const hydratedMetadata = new Map();
  const indexOnlyIds = [...new Set(records
    .filter(file => file?.indexMetadataOnly)
    .map(file => file.id || file.name)
    .filter(id => typeof id === 'string' && id.length > 0))];

  if (indexOnlyIds.length > 0) {
    if (typeof db.getManyWithMetadata === 'function') {
      const bulkRecords = await db.getManyWithMetadata(indexOnlyIds);
      if (bulkRecords instanceof Map) {
        for (const id of indexOnlyIds) {
          if (bulkRecords.has(id)) hydratedMetadata.set(id, bulkRecords.get(id));
        }
      } else if (bulkRecords && typeof bulkRecords === 'object') {
        for (const id of indexOnlyIds) {
          if (bulkRecords[id] !== undefined) hydratedMetadata.set(id, bulkRecords[id]);
        }
      }
    } else {
      await Promise.all(indexOnlyIds.map(async id => {
        hydratedMetadata.set(id, await db.getWithMetadata(id));
      }));
    }
  }

  return Promise.all(records.map(async file => {
    const id = file?.id || file?.name;
    let metadata = file?.metadata;
    if (file?.indexMetadataOnly) {
      const record = hydratedMetadata.get(id);
      if (record?.metadata) metadata = record.metadata;
    }
    return {
      name: id,
      metadata: await buildFileMetadataForManagement(db, env, metadata, context),
    };
  }));
}

function enrichS3Metadata(context, sourceMetadata, view) {
  if (sourceMetadata?.Channel !== 'S3') return;

  try {
    const channel = findConfiguredChannel(context.uploadConfig, 's3', sourceMetadata);
    if (!channel) return;

    const credentials = {
      endpoint: channel.endpoint,
      region: channel.region || 'auto',
      bucketName: channel.bucketName,
      pathStyle: channel.pathStyle || false,
      cdnDomain: channel.cdnDomain || '',
      key: sourceMetadata.S3FileKey,
    };

    if (!credentials.key) return;

    if (credentials.endpoint && credentials.bucketName) {
      view.S3Location = buildS3Location(credentials, credentials.key);
    }

    if (credentials.cdnDomain) {
      view.S3CdnFileUrl = buildCdnFileUrl(credentials.cdnDomain, credentials.key);
    }
  } catch (error) {
    console.warn('Failed to enrich S3 metadata:', error.message);
  }
}

function enrichHuggingFaceMetadata(context, sourceMetadata, view) {
  if (sourceMetadata?.Channel !== 'HuggingFace') return;

  try {
    const channel = findConfiguredChannel(context.uploadConfig, 'huggingface', sourceMetadata);
    if (!channel) return;

    const repo = sourceMetadata.HfObjectRepo || sourceMetadata.HfRepo || channel.repo;
    if (repo && sourceMetadata.HfFilePath) {
      view.HfFileUrl = `https://huggingface.co/datasets/${repo}/resolve/main/${sourceMetadata.HfFilePath}`;
    }
  } catch (error) {
    console.warn('Failed to enrich HuggingFace metadata:', error.message);
  }
}

function enrichWebDAVMetadata(context, sourceMetadata, view) {
  if (sourceMetadata?.Channel !== 'WebDAV') return;

  try {
    const channel = findConfiguredChannel(context.uploadConfig, 'webdav', sourceMetadata);
    if (!channel) return;

    if (channel.publicUrl && sourceMetadata.WebDAVFilePath) {
      view.WebDAVPublicUrl = buildWebDAVUrl(channel.publicUrl, sourceMetadata.WebDAVFilePath);
    }
  } catch (error) {
    console.warn('Failed to enrich WebDAV metadata:', error.message);
  }
}

export function buildS3Location(credentials, key) {
  const endpointHost = stripEndpointProtocol(credentials.endpoint);
  if (!endpointHost || !credentials.bucketName || !key) return '';

  if (credentials.pathStyle) {
    return `https://${endpointHost}/${credentials.bucketName}/${key}`;
  }

  return `https://${credentials.bucketName}.${endpointHost}/${key}`;
}

export function buildCdnFileUrl(cdnDomain, key) {
  if (!cdnDomain || !key) return '';
  return `${String(cdnDomain).replace(/\/+$/, '')}/${key}`;
}

function stripEndpointProtocol(endpoint) {
  return String(endpoint || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
}
