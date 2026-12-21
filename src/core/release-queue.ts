const RELEASE_QUEUE_PAGE_SIZE = 100

/** One page of a domain's release queue, with the queue's bounds at the moment of the read. */
export interface ReleaseQueuePage<T> {
  /** Position of the oldest queued entry. A release moves it forward. */
  head: number
  /** Position after the newest queued entry. */
  tail: number
  list: T[]
}

/**
 * Reads a domain's whole release queue, a page of 100 at a time.
 *
 * The node counts a page from the queue's current head, so a release
 * between two reads shifts the later page. The pages are joined by queue
 * position instead: a page that starts past the next unread entry is
 * read again from the new head, and an entry read twice is kept once.
 * Every entry queued from the first read to the last is in the result.
 */
export async function readReleaseQueue<T>(
  readPage: (pageIndex: number, pageSize: number) => Promise<ReleaseQueuePage<T>>
): Promise<T[]> {
  const entries: T[] = []
  let head = 0
  // Position of the first entry not read yet.
  let next = 0
  for (;;) {
    const pageIndex = Math.max(0, Math.floor((next - head) / RELEASE_QUEUE_PAGE_SIZE))
    const page = await readPage(pageIndex, RELEASE_QUEUE_PAGE_SIZE)
    head = page.head
    next = Math.max(next, head)
    if (next >= page.tail) return entries

    const start = head + pageIndex * RELEASE_QUEUE_PAGE_SIZE
    if (page.list.length < Math.min(RELEASE_QUEUE_PAGE_SIZE, page.tail - start)) {
      throw new Error('The node returned an incomplete page of the release queue.')
    }
    if (start > next) continue
    const unread = page.list.slice(next - start)
    entries.push(...unread)
    next += unread.length
    if (next >= page.tail) return entries
  }
}
