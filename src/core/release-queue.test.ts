import { describe, expect, it } from 'vitest'
import { readReleaseQueue } from './release-queue'

/** A queue that holds its own positions as entries. `before` runs ahead of each read, given the read's number. */
function queueOf(
  head: number,
  tail: number,
  before: (read: number, queue: { head: number; tail: number }) => void = () => {}
) {
  const queue = { head, tail }
  const pages: number[] = []
  const read = async (pageIndex: number, pageSize: number) => {
    before(pages.length, queue)
    pages.push(pageIndex)
    const list: number[] = []
    const start = queue.head + pageIndex * pageSize
    for (let i = start; i < Math.min(start + pageSize, queue.tail); i++) list.push(i)
    return { ...queue, list }
  }
  return { read, pages }
}

const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i)

describe('readReleaseQueue', () => {
  it('reads an empty queue in one read, also after releases', async () => {
    for (const at of [0, 40]) {
      const { read, pages } = queueOf(at, at)
      expect(await readReleaseQueue(read)).toEqual([])
      expect(pages).toEqual([0])
    }
  })

  it('reads every page of a queue that does not move, and none past its end', async () => {
    const { read, pages } = queueOf(7, 207)
    expect(await readReleaseQueue(read)).toEqual(range(7, 207))
    expect(pages).toEqual([0, 1])
  })

  it('skips no entry when releases move the head between two reads', async () => {
    const { read, pages } = queueOf(0, 250, (n, queue) => {
      if (n === 1) queue.head = 5
    })
    expect(await readReleaseQueue(read)).toEqual(range(0, 250))
    expect(pages).toEqual([0, 1, 0, 1, 2])
  })

  it('goes on from the new head when it passes the entries already read', async () => {
    const { read } = queueOf(0, 300, (n, queue) => {
      if (n === 1) queue.head = 130
    })
    expect(await readReleaseQueue(read)).toEqual([...range(0, 100), ...range(130, 300)])
  })

  it('reads the entries queued while it reads', async () => {
    const { read } = queueOf(0, 150, (n, queue) => {
      if (n === 1) queue.tail = 210
    })
    expect(await readReleaseQueue(read)).toEqual(range(0, 210))
  })

  it('stops when the queue empties between two reads', async () => {
    const { read } = queueOf(0, 150, (n, queue) => {
      if (n === 1) queue.head = 150
    })
    expect(await readReleaseQueue(read)).toEqual(range(0, 100))
  })

  it('fails on a page shorter than the bounds it names', async () => {
    const read = async () => ({ head: 0, tail: 3, list: [0, 1] })
    await expect(readReleaseQueue(read)).rejects.toThrow('incomplete page')
  })
})
