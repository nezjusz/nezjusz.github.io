// Keeps projects in this browser (IndexedDB), including their media files.
//   projects: { id, name, updated, length, data, files: [file ids] }
//   files:    file id -> File
const projectStore = (() => {
  let opening = null;

  function open() {
    opening ||= new Promise((resolve, reject) => {
      const request = indexedDB.open('kerf', 1);
      request.onupgradeneeded = () => {
        request.result.createObjectStore('projects', { keyPath: 'id' });
        request.result.createObjectStore('files');
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => { opening = null; reject(request.error); };
    });
    return opening;
  }

  const wait = request => new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

  // Runs work(projects, files) in one transaction, so a project is never saved
  // without its files
  async function transact(mode, work) {
    const db = await open();
    const transaction = db.transaction(['projects', 'files'], mode);
    const done = new Promise((resolve, reject) => {
      transaction.oncomplete = resolve;
      transaction.onabort = transaction.onerror = () => reject(transaction.error || new Error('Storage failed.'));
    });
    done.catch(() => {});
    const result = await work(transaction.objectStore('projects'), transaction.objectStore('files'));
    await done;
    return result;
  }

  // Deletes files no project uses any more
  async function sweep(projects, files) {
    const used = new Set((await wait(projects.getAll())).flatMap(p => p.files));
    for (const id of await wait(files.getAllKeys())) if (!used.has(id)) files.delete(id);
  }

  return {
    // media: Map of file id -> File
    save: (project, media) => transact('readwrite', async (projects, files) => {
      for (const [id, file] of media) {
        if (await wait(files.getKey(id)) === undefined) files.put(file, id);
      }
      projects.put({ ...project, files: [...media.keys()] });
    }),
    list: () => transact('readwrite', async (projects, files) => {
      for (const p of await wait(projects.getAll())) if (!p.files.length) projects.delete(p.id);
      await sweep(projects, files);
      return (await wait(projects.getAll())).sort((a, b) => b.updated - a.updated);
    }),
    load: id => transact('readonly', async (projects, files) => {
      const project = await wait(projects.get(id));
      if (!project) throw new Error('This project no longer exists.');
      const media = new Map();
      for (const file of project.files) media.set(file, await wait(files.get(file)));
      return { project, media };
    }),
    remove: id => transact('readwrite', async (projects, files) => {
      await wait(projects.delete(id));
      await sweep(projects, files);
    }),
  };
})();
