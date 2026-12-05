/**
 * One-off clone: wipe TARGET MongoDB, then copy every collection from SOURCE.
 * Usage:
 *   SOURCE_MONGODB_URL="..." TARGET_MONGODB_URL="..." node src/jobs/cloneTestingToMain.js --inspect
 *   SOURCE_MONGODB_URL="..." TARGET_MONGODB_URL="..." node src/jobs/cloneTestingToMain.js --clone
 */

const { MongoClient } = require('mongodb');

const SOURCE_URL = process.env.SOURCE_MONGODB_URL;
const TARGET_URL = process.env.TARGET_MONGODB_URL;
const BATCH_SIZE = 500;
const SYSTEM_DBS = new Set(['admin', 'local', 'config']);

function parseArgs() {
  const args = process.argv.slice(2);
  return {
    inspect: args.includes('--inspect'),
    clone: args.includes('--clone'),
  };
}

function dbNameFromUri(uri) {
  try {
    const parsed = new URL(uri.replace('mongodb+srv://', 'https://').replace('mongodb://', 'https://'));
    const name = parsed.pathname.replace(/^\//, '').trim();
    return name || null;
  } catch {
    return null;
  }
}

async function listNonSystemDbs(client) {
  const { databases } = await client.db().admin().listDatabases();
  return databases
    .map((db) => db.name)
    .filter((name) => !SYSTEM_DBS.has(name));
}

async function pickAppDb(client, uriLabel, uri) {
  const fromUri = dbNameFromUri(uri);
  if (fromUri) {
    return fromUri;
  }

  try {
    const names = await listNonSystemDbs(client);
    if (names.length === 1) return names[0];
    if (names.includes('test')) return 'test';
    if (names.length > 0) return names[0];
  } catch (error) {
    console.warn(`[${uriLabel}] listDatabases failed (${error.message}); falling back to "test"`);
  }

  return 'test';
}

async function describeDb(client, dbName, label) {
  const db = client.db(dbName);
  const collections = await db.listCollections().toArray();
  const summary = [];

  for (const col of collections) {
    const name = col.name;
    if (name.startsWith('system.')) continue;
    const count = await db.collection(name).countDocuments();
    const indexes = await db.collection(name).indexes();
    summary.push({
      name,
      type: col.type || 'collection',
      count,
      indexes: indexes.map((idx) => idx.name),
    });
  }

  summary.sort((a, b) => a.name.localeCompare(b.name));
  const totalDocs = summary.reduce((sum, col) => sum + col.count, 0);

  console.log(`\n=== ${label} ===`);
  console.log(`database: ${dbName}`);
  console.log(`collections: ${summary.length}`);
  console.log(`documents: ${totalDocs}`);
  for (const col of summary) {
    console.log(`  - ${col.name}: ${col.count} docs (${col.type}) indexes=[${col.indexes.join(', ')}]`);
  }

  return { dbName, summary, totalDocs };
}

async function copyCollection(sourceDb, targetDb, name) {
  const sourceCol = sourceDb.collection(name);
  const targetCol = targetDb.collection(name);
  const total = await sourceCol.countDocuments();

  if (total === 0) {
    await targetDb.createCollection(name).catch(() => {});
    const indexes = await sourceCol.indexes();
    const toCreate = indexes
      .filter((idx) => idx.name !== '_id_')
      .map(({ key, name: indexName, ...rest }) => {
        const options = { name: indexName, ...rest };
        delete options.v;
        delete options.ns;
        return { key, ...options };
      });
    if (toCreate.length) {
      await targetCol.createIndexes(toCreate);
    }
    console.log(`  ${name}: 0 docs (empty collection + indexes copied)`);
    return { name, copied: 0 };
  }

  let copied = 0;
  const cursor = sourceCol.find({}).batchSize(BATCH_SIZE);

  while (await cursor.hasNext()) {
    const batch = [];
    while (batch.length < BATCH_SIZE && (await cursor.hasNext())) {
      batch.push(await cursor.next());
    }
    if (batch.length) {
      await targetCol.insertMany(batch, { ordered: false });
      copied += batch.length;
      process.stdout.write(`  ${name}: ${copied}/${total}\r`);
    }
  }

  const indexes = await sourceCol.indexes();
  const toCreate = indexes
    .filter((idx) => idx.name !== '_id_')
    .map(({ key, name: indexName, ...rest }) => {
      const options = { name: indexName, ...rest };
      delete options.v;
      delete options.ns;
      return { key, ...options };
    });
  if (toCreate.length) {
    await targetCol.createIndexes(toCreate);
  }

  console.log(`  ${name}: ${copied}/${total} copied`);
  return { name, copied };
}

async function cloneDb(sourceClient, targetClient, sourceName, targetName) {
  if (SOURCE_URL === TARGET_URL) {
    throw new Error('SOURCE and TARGET URLs are the same. Refusing to clone.');
  }

  const sourceDb = sourceClient.db(sourceName);
  const targetDb = targetClient.db(targetName);

  const sourceCols = (await sourceDb.listCollections().toArray())
    .map((col) => col.name)
    .filter((name) => !name.startsWith('system.'))
    .sort();

  const targetCols = (await targetDb.listCollections().toArray())
    .map((col) => col.name)
    .filter((name) => !name.startsWith('system.'));

  console.log(`\nWiping ${targetCols.length} collections on MAIN (${targetName})...`);
  for (const name of targetCols) {
    await targetDb.collection(name).drop();
    console.log(`  dropped ${name}`);
  }

  console.log(`\nCopying ${sourceCols.length} collections from TESTING (${sourceName}) -> MAIN (${targetName})...`);
  const results = [];
  for (const name of sourceCols) {
    results.push(await copyCollection(sourceDb, targetDb, name));
  }

  console.log('\nVerifying document counts...');
  let mismatch = 0;
  for (const name of sourceCols) {
    const sourceCount = await sourceDb.collection(name).countDocuments();
    const targetCount = await targetDb.collection(name).countDocuments();
    const ok = sourceCount === targetCount;
    if (!ok) mismatch += 1;
    console.log(`  ${ok ? 'OK' : 'MISMATCH'} ${name}: source=${sourceCount} target=${targetCount}`);
  }

  if (mismatch) {
    throw new Error(`Clone finished with ${mismatch} collection count mismatch(es).`);
  }

  console.log('\nClone complete. All collection counts match.');
  return results;
}

async function main() {
  const { inspect, clone } = parseArgs();
  if (!SOURCE_URL || !TARGET_URL) {
    throw new Error('SOURCE_MONGODB_URL and TARGET_MONGODB_URL are required');
  }
  if (!inspect && !clone) {
    throw new Error('Pass --inspect or --clone');
  }

  const sourceClient = new MongoClient(SOURCE_URL, {
    maxPoolSize: 5,
    connectTimeoutMS: 60000,
    serverSelectionTimeoutMS: 30000,
  });
  const targetClient = new MongoClient(TARGET_URL, {
    maxPoolSize: 5,
    connectTimeoutMS: 60000,
    serverSelectionTimeoutMS: 30000,
  });

  try {
    await Promise.all([sourceClient.connect(), targetClient.connect()]);
    const sourceName = await pickAppDb(sourceClient, 'TESTING', SOURCE_URL);
    const targetName = await pickAppDb(targetClient, 'MAIN', TARGET_URL);

    const sourceInfo = await describeDb(sourceClient, sourceName, 'TESTING');
    const targetInfo = await describeDb(targetClient, targetName, 'MAIN (before)');

    if (inspect && !clone) {
      console.log('\nInspect only. No data was changed.');
      return;
    }

    console.log(`\nAbout to WIPE MAIN database "${targetInfo.dbName}" and copy ${sourceInfo.totalDocs} docs from TESTING "${sourceInfo.dbName}".`);
    await cloneDb(sourceClient, targetClient, sourceName, targetName);
    await describeDb(targetClient, targetName, 'MAIN (after)');
  } finally {
    await Promise.allSettled([sourceClient.close(), targetClient.close()]);
  }
}

main().catch((error) => {
  console.error('\nClone failed:', error.message);
  process.exit(1);
});
