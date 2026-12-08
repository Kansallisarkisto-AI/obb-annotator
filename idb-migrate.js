/* ===================================================================
   One-time IndexedDB migration helper.

   The browser databases were renamed when the app became the
   "SfRD OBB Annotator". To avoid silently losing an existing project
   backup (or 100+ MB of already-downloaded ONNX models), the first time
   the new database is opened its stores are filled from the legacy
   database of the old name (record by record, so large model blobs are
   never all held in memory at once), after which the legacy database
   is deleted. Needs indexedDB.databases(); browsers without it simply
   skip the migration.
   =================================================================== */
(function (root) {
"use strict";

function reqP(req) {
  return new Promise(function (res, rej) {
    req.onsuccess = function () { res(req.result); };
    req.onerror = function () { rej(req.error); };
  });
}

async function legacyExists(name) {
  if (!root.indexedDB || typeof root.indexedDB.databases !== "function") return false;
  try {
    var list = await root.indexedDB.databases();
    return list.some(function (d) { return d && d.name === name; });
  } catch (e) { return false; }
}

// newDb: an already-open IDBDatabase with the target object stores.
// Copies each store of the legacy DB into the same-named store of newDb, but only
// when that target store is still empty, then deletes the legacy DB.
async function migrateInto(legacyName, newDb) {
  if (!(await legacyExists(legacyName))) return 0;
  var copied = 0;
  var old = await new Promise(function (resolve, reject) {
    var r = root.indexedDB.open(legacyName);
    r.onsuccess = function () { resolve(r.result); };
    r.onerror = function () { reject(r.error); };
  });
  try {
    var names = Array.prototype.slice.call(old.objectStoreNames);
    for (var i = 0; i < names.length; i++) {
      var store = names[i];
      if (!newDb.objectStoreNames.contains(store)) continue;
      var existing = await reqP(newDb.transaction(store, "readonly").objectStore(store).count());
      if (existing > 0) continue;
      var keys = await reqP(old.transaction(store, "readonly").objectStore(store).getAllKeys());
      for (var k = 0; k < keys.length; k++) {
        var rec = await reqP(old.transaction(store, "readonly").objectStore(store).get(keys[k]));
        if (rec === undefined) continue;
        await new Promise(function (res, rej) {
          var tx = newDb.transaction(store, "readwrite");
          tx.objectStore(store).put(rec);
          tx.oncomplete = res; tx.onerror = tx.onabort = function () { rej(tx.error); };
        });
        copied++;
      }
    }
  } finally {
    old.close();
  }
  try { root.indexedDB.deleteDatabase(legacyName); } catch (e) { /* ignore */ }
  if (copied) console.log("[sfrd-obb-annotator] migrated " + copied + " record(s) from legacy browser database “" + legacyName + "”");
  return copied;
}

root.SfrdIdbMigrate = { migrateInto: migrateInto };
})(typeof window !== "undefined" ? window : self);
