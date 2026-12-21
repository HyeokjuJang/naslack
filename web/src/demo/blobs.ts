/**
 * 데모에서 올린 파일의 내용을 IndexedDB 에 둔다 (키는 파일 id).
 * blob: 주소는 화면을 다시 불러오면 사라지고 sessionStorage 는 몇 MB 뿐이라, 사진 · 영상 · PDF 는 여기서 되살린다.
 * IndexedDB 를 쓸 수 없는 환경에서는 모두 조용히 실패하고, 부른 쪽(upload.ts · index.ts)이 다른 길로 간다.
 * 데모를 나가면 shell/state.ts 가 이 데이터베이스를 통째로 지운다.
 */
import { registerBlob } from './assets/assets'

/** shell/state.ts 의 DEMO_FILES_DB 와 같은 이름 */
const NAME = 'naslack.demo.files'
const STORE = 'blobs'

let opening: Promise<IDBDatabase | null> | null = null

function open(): Promise<IDBDatabase | null> {
  opening ??= new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(NAME, 1)
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE)
      }
      req.onsuccess = () => {
        // 데모를 나가며 지울 때 막고 있지 않게 한다
        req.result.onversionchange = () => {
          req.result.close()
          opening = null
        }
        resolve(req.result)
      }
      req.onerror = () => resolve(null)
      req.onblocked = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
  return opening
}

function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  return open().then(
    (idb) =>
      new Promise<T | undefined>((resolve, reject) => {
        if (!idb) return reject(new Error('IndexedDB 를 쓸 수 없습니다'))
        let out: T | undefined
        try {
          const tx = idb.transaction(STORE, mode)
          const req = fn(tx.objectStore(STORE))
          if (req) req.onsuccess = () => (out = req.result)
          tx.oncomplete = () => resolve(out)
          tx.onerror = () => reject(tx.error ?? new Error('저장하지 못했습니다'))
          tx.onabort = () => reject(tx.error ?? new Error('저장하지 못했습니다'))
        } catch (e) {
          reject(e)
        }
      }),
  )
}

/** 내용을 저장한다. 저장했으면 true (용량 부족 · 사용 불가면 false) */
export const putBlob = (id: string, blob: Blob): Promise<boolean> =>
  run('readwrite', (s) => void s.put(blob, id)).then(
    () => true,
    () => false,
  )

export const deleteBlobs = (ids: string[]): Promise<void> =>
  ids.length
    ? run('readwrite', (s) => {
        for (const id of ids) s.delete(id)
      }).then(
        () => undefined,
        () => undefined,
      )
    : Promise.resolve()

export const clearBlobs = (): Promise<void> =>
  run('readwrite', (s) => void s.clear()).then(
    () => undefined,
    () => undefined,
  )

/**
 * 저장해 둔 내용을 blob: 주소로 되살린다 (화면을 다시 불러온 직후 한 번).
 * keep 에 없는 것은 지운 파일의 찌꺼기라 함께 치운다.
 */
export async function restoreBlobs(keep: Set<string>): Promise<void> {
  try {
    const keys = ((await run<IDBValidKey[]>('readonly', (s) => s.getAllKeys())) ?? []).map(String)
    const stale = keys.filter((k) => !keep.has(k))
    for (const id of keys) {
      if (!keep.has(id)) continue
      const blob = await run<unknown>('readonly', (s) => s.get(id))
      if (blob instanceof Blob) registerBlob(id, URL.createObjectURL(blob))
    }
    await deleteBlobs(stale)
  } catch {
    // 되살리지 못한 파일은 index.ts 가 목록에서 정리한다
  }
}
