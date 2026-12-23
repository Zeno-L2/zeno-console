import { Hash, settlement } from 'znn-typescript-sdk'
import type { AccountBlockTemplate, SettlementDomainInfo, SettlementTimeChallenge } from 'znn-typescript-sdk'
import type { NetworkRules } from '../config'
import { SettlementWriteService } from './settlement-write-service'

export type FieldType = 'u8' | 'u32' | 'u64' | 'u256' | 'text' | 'hash' | 'address' | 'hex' | 'u8list'

export interface AdminField {
  key: string
  label: string
  type: FieldType
  help?: string
  placeholder?: string
  /** What the field starts with. */
  default?: string
}

/** How long a change waits between its propose and its apply. */
export type DelayKind = 'soft' | 'domainDelays' | 'assetLimit' | 'domainUpgrade'

export type TimedMethod = settlement.SettlementChallengeMethod

export interface AdminAction<M extends TimedMethod = TimedMethod> {
  method: M
  title: string
  description: string
  delay: DelayKind | 'firstRegistration'
  fields: AdminField[]
  /** Parses the typed texts into the call's parameters. Throws an Error that names the bad field. */
  parse(texts: Record<string, string>, rules: NetworkRules | null): settlement.SettlementChallengeParams[M]
  /** Builds the unsigned send for `params`. */
  build(writer: SettlementWriteService, params: settlement.SettlementChallengeParams[M]): AccountBlockTemplate
}

const DELAY_TEXT: Record<AdminAction['delay'], string> = {
  soft: 'SoftDelay: one epoch, about 24 hours on mainnet.',
  domainDelays: 'SoftDelay, one epoch; when a delay goes down, the old delay instead.',
  assetLimit:
    'SoftDelay, one epoch, for a first limit; AdministratorDelay, two epochs (12 momentums on a devnet build), to raise one. Settlement refuses a lower limit.',
  domainUpgrade: "The domain's runtime upgrade delay.",
  firstRegistration: 'None at first registration. A change to a registered domain waits.',
}
export const delayText = (action: AdminAction) => DELAY_TEXT[action.delay]

// --- Field parsers ---

function integer(name: string, text: string, max: bigint): bigint {
  const t = (text ?? '').trim()
  if (!/^\d+$/.test(t)) throw new Error(`${name} must be a whole number.`)
  const n = BigInt(t)
  if (n > max) throw new Error(`${name} is above ${max}.`)
  return n
}

const u8 = (name: string, text: string) => Number(integer(name, text, 255n))
const u32 = (name: string, text: string) => Number(integer(name, text, 0xffffffffn))
const u64 = (name: string, text: string) => integer(name, text, 0xffffffffffffffffn)
const u256 = (name: string, text: string) => integer(name, text, (1n << 256n) - 1n)

function hash(name: string, text: string): Hash {
  const t = (text ?? '').trim().replace(/^0x/i, '')
  if (!/^[0-9a-fA-F]{64}$/.test(t)) throw new Error(`${name} must be 32 bytes (64 hex digits).`)
  return Hash.parse(t.toLowerCase())
}

/** A 32-byte asset id that is 22 zero bytes then the ZTS bytes. */
function canonicalAssetId(name: string, text: string): Hash {
  const id = hash(name, text)
  try {
    settlement.ztsFromAssetId(id)
  } catch {
    throw new Error('The asset id must be 22 zero bytes then the ZTS bytes.')
  }
  return id
}

function hex(name: string, text: string): Uint8Array {
  const t = (text ?? '').trim().replace(/^0x/i, '')
  if (!/^([0-9a-fA-F]{2})*$/.test(t)) throw new Error(`${name} must be hex.`)
  return Uint8Array.from(Buffer.from(t, 'hex'))
}

// go-zenon MaxRuntimeValueCeiling: the largest maxExecutionResult,
// maxStateValueSize, maxEventDataSize and maxChunkedPayload Settlement
// accepts.
const MAX_RUNTIME_VALUE = 1024 * 1024
// go-zenon MaxOutboxPerExecutionCeiling.
const MAX_OUTBOX_PER_EXECUTION = 255
// go-zenon IsInputGasInBounds: maxInputGas must be below math.MaxInt64.
const INPUT_GAS_LIMIT = (1n << 63n) - 1n

/** The WASM runtimeConfig defaults, with the attestation test domain's max_input_gas. */
const DEFAULT_RUNTIME_CONFIG_HEX = Buffer.from(
  settlement.encodeRuntimeConfig({
    maxCallPayload: settlement.MaxCallPayload, maxInputGas: settlement.MaxInputGas, maxReturnData: 4096,
    maxExecutionResult: 32768, maxStateValueSize: 16384, maxEventsPerExecution: 64, maxEventDataSize: 1024,
    maxTopicsPerEvent: 4, maxOutboxPerExecution: 32, maxChunkedPayload: 262144,
    storageFees: settlement.StorageFees.SETTLEMENT_QUOTA,
  })
).toString('hex')

/**
 * Why Settlement refuses `c` at RegisterDomain, or null. Applies the
 * rules of go-zenon validateRuntimeConfig, in its order.
 */
export function runtimeConfigProblem(c: settlement.RuntimeConfig): string | null {
  const zeroChecks: [string, number | bigint][] = [
    ['maxCallPayload', c.maxCallPayload],
    ['maxInputGas', c.maxInputGas],
    ['maxReturnData', c.maxReturnData],
    ['maxEventsPerExecution', c.maxEventsPerExecution],
    ['maxTopicsPerEvent', c.maxTopicsPerEvent],
    ['maxOutboxPerExecution', c.maxOutboxPerExecution],
    ['maxChunkedPayload', c.maxChunkedPayload],
  ]
  for (const [field, v] of zeroChecks) {
    if (v === 0 || v === 0n) return `${field} is 0; Settlement needs it above 0.`
  }
  if (c.maxCallPayload > settlement.MaxOnChainCommitmentSize) {
    return `maxCallPayload ${c.maxCallPayload} is above ${settlement.MaxOnChainCommitmentSize}, the largest CallL2 payload Settlement accepts.`
  }
  if (c.maxInputGas >= INPUT_GAS_LIMIT) return `maxInputGas ${c.maxInputGas} is not below ${INPUT_GAS_LIMIT}.`
  if (c.maxOutboxPerExecution > MAX_OUTBOX_PER_EXECUTION) {
    return `maxOutboxPerExecution ${c.maxOutboxPerExecution} is above ${MAX_OUTBOX_PER_EXECUTION}.`
  }
  if (c.maxReturnData > c.maxExecutionResult) {
    return `maxReturnData ${c.maxReturnData} is above maxExecutionResult ${c.maxExecutionResult}.`
  }
  const ranged: [string, number][] = [
    ['maxExecutionResult', c.maxExecutionResult],
    ['maxStateValueSize', c.maxStateValueSize],
    ['maxEventDataSize', c.maxEventDataSize],
    ['maxChunkedPayload', c.maxChunkedPayload],
  ]
  for (const [field, v] of ranged) {
    if (v < 1 || v > MAX_RUNTIME_VALUE) return `${field} ${v} is outside 1 to ${MAX_RUNTIME_VALUE}.`
  }
  if (!(Object.values(settlement.StorageFees) as number[]).includes(c.storageFees)) {
    return `storageFees ${c.storageFees} is neither 0 (SETTLEMENT_QUOTA) nor 1 (RUNTIME).`
  }
  return null
}

/** The hex bytes of a version-1 runtimeConfig Settlement accepts. Throws an Error that names the field. */
function runtimeConfig(name: string, text: string): Uint8Array {
  const bytes = hex(name, text)
  let config: settlement.RuntimeConfig
  try {
    config = settlement.decodeRuntimeConfig(bytes)
  } catch (err) {
    throw new Error(`${name} is not a version-1 runtimeConfig: ${(err as Error).message}`)
  }
  const problem = runtimeConfigProblem(config)
  if (problem) throw new Error(`${name}'s ${problem}`)
  return bytes
}

function u8list(name: string, text: string): number[] {
  const parts = (text ?? '').split(',').map((p) => p.trim()).filter((p) => p !== '')
  return parts.map((p) => u8(name, p))
}

// go-zenon WithdrawalDelayMax (MomentumsPerEpoch * 14): the longest
// withdrawal and runtime upgrade delay.
const WITHDRAWAL_DELAY_MAX = 120960n
// go-zenon MaxBatchWithdrawalFloor and MaxBatchWithdrawalCeiling.
const MAX_BATCH_WITHDRAWAL_FLOOR = 1n
const MAX_BATCH_WITHDRAWAL_CEILING = 100000000000000n
// go-zenon ZnnPerByteOfPayloadFloor and ZnnPerByteOfPayloadCeiling,
// and ZnnPerByteOfStateFloor and ZnnPerByteOfStateCeiling: both prices.
const PRICE_FLOOR = 1n
const PRICE_CEILING = 100000000n

/**
 * Throws an Error when Settlement refuses the delays: the withdrawal
 * delay outside its bounds, or a runtime upgrade delay below the
 * larger of its minimum and the withdrawal delay, or above the maximum.
 */
function checkDelays(withdrawalDelay: bigint, runtimeUpgradeDelay: bigint, rules: NetworkRules | null): void {
  if (rules === null) {
    throw new Error(
      "The console does not know this network's WithdrawalDelayMin and MinRuntimeUpgradeDelay, so it cannot check the delays."
    )
  }
  if (withdrawalDelay < rules.withdrawalDelayMin || withdrawalDelay > WITHDRAWAL_DELAY_MAX) {
    throw new Error(
      `The withdrawal delay must be from ${rules.withdrawalDelayMin} to ${WITHDRAWAL_DELAY_MAX} momentums on this network.`
    )
  }
  const low = rules.minRuntimeUpgradeDelay > withdrawalDelay ? rules.minRuntimeUpgradeDelay : withdrawalDelay
  if (runtimeUpgradeDelay < low || runtimeUpgradeDelay > WITHDRAWAL_DELAY_MAX) {
    throw new Error(
      `The runtime upgrade delay must be from ${low} to ${WITHDRAWAL_DELAY_MAX} momentums: at least MinRuntimeUpgradeDelay ${rules.minRuntimeUpgradeDelay} and the withdrawal delay.`
    )
  }
}

/** The fields Settlement accepts one value of at RegisterDomain. */
const FIXED_FIELDS: [string, number, string][] = [
  ['domainClass', settlement.DomainClass.EXECUTION, 'EXECUTION'],
  ['inputSource', settlement.InputSource.L1_NATIVE, 'L1_NATIVE'],
  ['execProfile', settlement.ExecProfile.ATTESTATION, 'ATTESTATION'],
  ['foreignProfile', settlement.ForeignProfile.NONE, 'NONE'],
  ['finalityModel', settlement.FinalityModel.DELAY, 'DELAY'],
]

/** The fields Settlement accepts a short list of values for. */
const CHOICE_FIELDS: [string, number[]][] = [
  ['proposerPolicy', [settlement.ProposerPolicy.SINGLE, settlement.ProposerPolicy.ROUND_ROBIN]],
  ['runtimeKind', [settlement.RuntimeKind.WASM, settlement.RuntimeKind.EVM]],
  ['status', [settlement.DomainStatus.ACTIVE, settlement.DomainStatus.PAUSED]],
]

const domainId: AdminField = { key: 'domainId', label: 'Domain id', type: 'u32' }

/** The time-challenged administrator methods, each with its form fields and its builder. */
export const TIMED_ACTIONS: AdminAction[] = [
  {
    method: 'SetPeripheryConfig',
    title: 'Set periphery prices',
    description:
      'The ZNN price per byte of chunked-input payload and per byte of contract state, and the fallback delay T after which any executor may submit a stalled batch.',
    delay: 'soft',
    fields: [
      { key: 'znnPerByteOfPayload', label: 'ZNN per byte of payload (base units)', type: 'u256' },
      { key: 'znnPerByteOfState', label: 'ZNN per byte of state (base units)', type: 'u256' },
      { key: 'fallbackDelay', label: 'Fallback delay T (momentums)', type: 'u64', help: 'From FallbackDelayMin to FallbackDelayMax: 60 to 2160 on mainnet, 6 to 15 on a devnet build.' },
    ],
    parse: (t, rules) => {
      const fallbackDelay = u64('The fallback delay', t.fallbackDelay)
      const znnPerByteOfPayload = u256('The payload price', t.znnPerByteOfPayload)
      const znnPerByteOfState = u256('The state price', t.znnPerByteOfState)
      for (const [name, price] of [['payload', znnPerByteOfPayload], ['state', znnPerByteOfState]] as const) {
        if (price < PRICE_FLOOR || price > PRICE_CEILING) {
          throw new Error(`The ${name} price must be from ${PRICE_FLOOR} to ${PRICE_CEILING} base units of ZNN per byte.`)
        }
      }
      if (rules === null) {
        throw new Error("The console does not know this network's FallbackDelayMin and FallbackDelayMax, so it cannot check T.")
      }
      if (fallbackDelay < rules.fallbackDelayMin || fallbackDelay > rules.fallbackDelayMax) {
        throw new Error(
          `The fallback delay must be from ${rules.fallbackDelayMin} to ${rules.fallbackDelayMax} momentums on this network.`
        )
      }
      return { znnPerByteOfPayload, znnPerByteOfState, fallbackDelay }
    },
    build: (w, p) => {
      const q = p as { znnPerByteOfPayload: bigint; znnPerByteOfState: bigint; fallbackDelay: bigint }
      return w.setPeripheryConfig(q.znnPerByteOfPayload, q.znnPerByteOfState, q.fallbackDelay)
    },
  } as AdminAction,
  {
    method: 'SetDomainConfig',
    title: 'Set domain delays',
    description: "A domain's withdrawal delay and runtime upgrade delay, in momentums.",
    delay: 'domainDelays',
    fields: [
      domainId,
      { key: 'withdrawalDelay', label: 'Withdrawal delay (momentums)', type: 'u64' },
      { key: 'runtimeUpgradeDelay', label: 'Runtime upgrade delay (momentums)', type: 'u64' },
    ],
    parse: (t, rules) => {
      const domainId = u32('The domain id', t.domainId)
      const withdrawalDelay = u64('The withdrawal delay', t.withdrawalDelay)
      const runtimeUpgradeDelay = u64('The runtime upgrade delay', t.runtimeUpgradeDelay)
      checkDelays(withdrawalDelay, runtimeUpgradeDelay, rules)
      return { domainId, withdrawalDelay, runtimeUpgradeDelay }
    },
    build: (w, p) => {
      const q = p as { domainId: number; withdrawalDelay: bigint; runtimeUpgradeDelay: bigint }
      return w.setDomainConfig(q.domainId, q.withdrawalDelay, q.runtimeUpgradeDelay)
    },
  } as AdminAction,
  {
    method: 'SetAssetConfig',
    title: 'Set an asset limit',
    description:
      "The most a batch may withdraw of one asset, in the asset's base units. Only ZNN, QSR and tokens an embedded contract owns, such as bridged tokens, take a limit. A user-issued token has none: its deposits are uncapped.",
    delay: 'assetLimit',
    fields: [
      domainId,
      { key: 'assetId', label: 'Asset id', type: 'hash', help: '22 zero bytes then the ZTS bytes.' },
      { key: 'maxBatchWithdrawal', label: 'Max batch withdrawal', type: 'u256' },
    ],
    parse: (t) => {
      const domainId = u32('The domain id', t.domainId)
      const assetId = canonicalAssetId('The asset id', t.assetId)
      const maxBatchWithdrawal = u256('The limit', t.maxBatchWithdrawal)
      if (maxBatchWithdrawal < MAX_BATCH_WITHDRAWAL_FLOOR || maxBatchWithdrawal > MAX_BATCH_WITHDRAWAL_CEILING) {
        throw new Error(
          `The limit must be from ${MAX_BATCH_WITHDRAWAL_FLOOR} to ${MAX_BATCH_WITHDRAWAL_CEILING} base units (MaxBatchWithdrawalFloor to MaxBatchWithdrawalCeiling).`
        )
      }
      return { domainId, assetId, maxBatchWithdrawal }
    },
    build: (w, p) => {
      const q = p as { domainId: number; assetId: Hash; maxBatchWithdrawal: bigint }
      return w.setAssetConfig(q.domainId, q.assetId, q.maxBatchWithdrawal)
    },
  } as AdminAction,
  {
    method: 'SetApprovedDAModes',
    title: 'Set approved DA modes',
    description:
      'The data availability modes a domain may submit batches under. A new domain starts with DA mode 0 approved and needs no SetApprovedDAModes before its first batch.',
    delay: 'soft',
    fields: [domainId, { key: 'modes', label: 'Modes', type: 'u8list', help: 'Comma separated. 0 is best effort.', default: '0' }],
    parse: (t) => {
      const domainId = u32('The domain id', t.domainId)
      const modes = u8list('The modes', t.modes)
      if (modes.length !== 1 || modes[0] !== 0) throw new Error('Settlement accepts only DA mode 0, listed once.')
      return { domainId, modes }
    },
    build: (w, p) => {
      const q = p as { domainId: number; modes: number[] }
      return w.setApprovedDAModes(q.domainId, q.modes)
    },
  } as AdminAction,
  {
    method: 'RegisterDomain',
    title: 'Register or change a domain',
    description:
      'Registers a domain, or changes a registered one. For a registered domain only runtimeConfig and status may differ from the stored record, and maxStateValueSize may not go down. A new domain starts with DA mode 0 approved, so it needs no SetApprovedDAModes before its first batch. Settlement derives the STF spec hash from the record.',
    delay: 'firstRegistration',
    fields: [
      domainId,
      { key: 'domainClass', label: 'Domain class', type: 'u8', default: String(settlement.DomainClass.EXECUTION) },
      { key: 'runtimeKind', label: 'Runtime kind', type: 'u8', default: String(settlement.RuntimeKind.WASM) },
      { key: 'genesisStateRoot', label: 'Genesis state root', type: 'hash',
        help: "The domain's state root before its first batch. A WASM domain starts from 32 zero bytes." },
      { key: 'runtimeConfig', label: 'Runtime config (hex)', type: 'hex', default: DEFAULT_RUNTIME_CONFIG_HEX,
        help: 'Version 1, 40 bytes. The default is the WASM defaults for an attestation domain.' },
      { key: 'inputSource', label: 'Input source', type: 'u8', default: String(settlement.InputSource.L1_NATIVE) },
      { key: 'execProfile', label: 'Exec profile', type: 'u8', default: String(settlement.ExecProfile.ATTESTATION) },
      { key: 'foreignProfile', label: 'Foreign profile', type: 'u8', default: String(settlement.ForeignProfile.NONE) },
      { key: 'profileConfig', label: 'Profile config (hex)', type: 'hex', default: '' },
      { key: 'chainBinding', label: 'Chain binding (hex)', type: 'hex', default: '' },
      { key: 'proposerPolicy', label: 'Proposer policy', type: 'u8', default: String(settlement.ProposerPolicy.SINGLE),
        help: '3 round robin. Settlement takes 0, a single proposer, only while at most one executor is active. It can never change once the domain is registered.' },
      { key: 'finalityModel', label: 'Finality model', type: 'u8', default: String(settlement.FinalityModel.DELAY),
        help: 'Must equal the stored record for a registered domain.' },
      { key: 'status', label: 'Status', type: 'u8', default: String(settlement.DomainStatus.ACTIVE), help: '0 active, 1 paused. Applied at once, not time-challenged.' },
      { key: 'withdrawalDelay', label: 'Withdrawal delay (momentums)', type: 'u64' },
      { key: 'runtimeUpgradeDelay', label: 'Runtime upgrade delay (momentums)', type: 'u64' },
    ],
    parse: (t, rules) => {
      const params = {
        domainId: u32('The domain id', t.domainId),
        domainClass: u8('The domain class', t.domainClass),
        runtimeKind: u8('The runtime kind', t.runtimeKind),
        genesisStateRoot: hash('The genesis state root', t.genesisStateRoot),
        inputSource: u8('The input source', t.inputSource),
        execProfile: u8('The exec profile', t.execProfile),
        foreignProfile: u8('The foreign profile', t.foreignProfile),
        profileConfig: hex('The profile config', t.profileConfig),
        chainBinding: hex('The chain binding', t.chainBinding),
        proposerPolicy: u8('The proposer policy', t.proposerPolicy),
        finalityModel: u8('The finality model', t.finalityModel),
        status: u8('The status', t.status),
        withdrawalDelay: u64('The withdrawal delay', t.withdrawalDelay),
        runtimeUpgradeDelay: u64('The runtime upgrade delay', t.runtimeUpgradeDelay),
      }
      if (params.domainId === 0) throw new Error('Domain id 0 is reserved; Settlement refuses it.')
      for (const [field, value, name] of FIXED_FIELDS) {
        const given = params[field as keyof typeof params]
        if (given !== value) throw new Error(`${field} must be ${value} (${name}); Settlement accepts no other value.`)
      }
      for (const [field, accepted] of CHOICE_FIELDS) {
        const given = params[field as keyof typeof params] as number
        if (!accepted.includes(given)) throw new Error(`${field} ${given} is not one Settlement accepts.`)
      }
      if (params.profileConfig.length > 0) throw new Error('profileConfig must be empty.')
      if (params.chainBinding.length > 0) throw new Error('chainBinding must be empty.')
      const config = runtimeConfig('The runtime config', t.runtimeConfig)
      checkDelays(params.withdrawalDelay, params.runtimeUpgradeDelay, rules)
      return { ...params, runtimeConfig: config }
    },
    build: (w, p) => w.registerDomain(p as RegisterParams),
  } as AdminAction,
]

type RegisterParams = Parameters<SettlementWriteService['registerDomain']>[0]

export const actionFor = (method: TimedMethod): AdminAction => {
  const found = TIMED_ACTIONS.find((a) => a.method === method)
  if (!found) throw new Error(`no admin action for ${method}`)
  return found
}

/**
 * `RegisterDomain` carries more fields than its `paramsHash` covers. The hash
 * takes the domain id, the STF spec fields and the two delays.
 */
export interface Hashed {
  key: string
  hash: string
}

export function hashOf(action: AdminAction, params: unknown): Hashed {
  const m = action.method
  const p = params as never
  return {
    key: settlement.settlementChallengeKey(m, p),
    hash: settlement.settlementParamsHash(m, p).toString(),
  }
}

// --- Matching a proposal to the pending challenge ---

export type ProposalState =
  /** Nothing is pending under the key. Sending proposes the change. */
  | { kind: 'none' }
  /** This exact proposal is pending and not yet due. */
  | { kind: 'pending'; dueHeight: number; expiresAtHeight: number; remaining: number }
  /** This exact proposal is due. Sending it applies the change. */
  | { kind: 'ready'; dueHeight: number; expiresAtHeight: number }
  /** Another proposal holds the key. Sending these parameters restarts the challenge. */
  | { kind: 'different'; dueHeight: number; pendingHash: string }
  /** This exact proposal lapsed. Sending it starts a new challenge. */
  | { kind: 'lapsed'; expiresAtHeight: number }

/** Compares the typed proposal's key and hash with the challenges on chain. */
export function evaluateProposal(
  hashed: Hashed,
  challenges: SettlementTimeChallenge[],
  frontierHeight: number
): ProposalState {
  const pending = challenges.find((c) => c.methodName === hashed.key)
  if (!pending) return { kind: 'none' }
  if (pending.paramsHash.toString() !== hashed.hash) {
    return { kind: 'different', dueHeight: pending.dueHeight, pendingHash: pending.paramsHash.toString() }
  }
  if (pending.isExpired || frontierHeight >= pending.expiresAtHeight) {
    return { kind: 'lapsed', expiresAtHeight: pending.expiresAtHeight }
  }
  return frontierHeight >= pending.dueHeight
    ? { kind: 'ready', dueHeight: pending.dueHeight, expiresAtHeight: pending.expiresAtHeight }
    : {
        kind: 'pending',
        dueHeight: pending.dueHeight,
        expiresAtHeight: pending.expiresAtHeight,
        remaining: pending.dueHeight - frontierHeight,
      }
}

/** Execute is allowed only for the exact pending proposal once it is due. */
export const canExecute = (state: ProposalState) => state.kind === 'ready'

/** What one send of a change does. */
export interface SendEffect {
  /** It registers the domain at once, because the domain is new. */
  registers: boolean
  /** The status it gives a registered domain at once, or null when that stays. */
  status: number | null
  /** It proposes or executes a change that waits for the delay. */
  challenge: boolean
}

/**
 * What one send of `params` does. Only RegisterDomain acts outside the
 * time challenge: it registers a new domain, and it applies the status
 * of a registered one, on the first send. `record` is what Settlement
 * stores for the domain, or null when it is not registered.
 */
export function effectOf(
  method: TimedMethod,
  params: unknown,
  record: Pick<SettlementDomainInfo, 'runtimeConfig' | 'status'> | null
): SendEffect {
  if (method !== 'RegisterDomain') return { registers: false, status: null, challenge: true }
  if (record === null) return { registers: true, status: null, challenge: false }
  const p = params as { runtimeConfig: Uint8Array; status: number }
  return {
    registers: false,
    status: p.status === record.status ? null : p.status,
    challenge: !Buffer.from(p.runtimeConfig).equals(record.runtimeConfig),
  }
}

/** The params a RegisterDomain call is checked by. */
type RegisterDomainParams = settlement.SettlementChallengeParams['RegisterDomain'] & {
  proposerPolicy: number
  finalityModel: number
  status: number
}

/** The fields no call can change once the domain is registered. */
const IDENTITY_FIELDS = ['proposerPolicy', 'finalityModel', 'runtimeKind', 'genesisStateRoot'] as const

/** The field that differs from the stored one although no call can change it, or null. */
function identityProblem(
  p: RegisterDomainParams,
  record: Partial<Pick<SettlementDomainInfo, (typeof IDENTITY_FIELDS)[number]>>
): string | null {
  const field = IDENTITY_FIELDS.find((f) => String(p[f]) !== String(record[f]))
  return field ? `${field} ${p[field]} differs from the stored ${record[field]}. Settlement refuses the call.` : null
}

/** Settlement takes no runtime change while the domain's delays are about to change. */
const delaysPending = (domainId: number, challenges: SettlementTimeChallenge[], frontierHeight: number): string | null =>
  challenges.some((c) => c.methodName === `SetDomainConfig/${domainId}` && !c.isExpired && frontierHeight < c.expiresAtHeight)
    ? 'A SetDomainConfig change is pending for this domain, so Settlement refuses a runtime change until it completes or lapses.'
    : null

/**
 * Why Settlement would refuse a RegisterDomain call of which none is due,
 * or null when it takes the call. `record` is what it stores for the
 * domain, null when that is not registered. `previous` says whether the
 * domain with the id before it is.
 */
export function registerProblem(
  params: unknown,
  record: SettlementDomainInfo | null,
  previous: boolean,
  challenges: SettlementTimeChallenge[],
  frontierHeight: number
): string | null {
  const p = params as RegisterDomainParams
  if (record === null) {
    return previous || p.domainId === 1
      ? null
      : `Domain ${p.domainId - 1} is not registered. Settlement takes new domains only in the order of their ids.`
  }
  const identity = identityProblem(p, record)
  if (identity) return identity
  for (const field of ['withdrawalDelay', 'runtimeUpgradeDelay'] as const) {
    if (p[field] !== BigInt(record[field])) {
      return `${field} ${p[field]} differs from the domain's ${record[field]}. Settlement refuses the call. "${actionFor('SetDomainConfig').title}" changes the delays.`
    }
  }
  const [now, next] = [record.runtimeConfig, p.runtimeConfig].map((c) => settlement.decodeRuntimeConfig(c).maxStateValueSize)
  if (next < now) return `maxStateValueSize ${next} is below the domain's ${now}. Settlement refuses the call, because a stored value can be that large.`
  const { status, challenge } = effectOf('RegisterDomain', params, record)
  if (status === null && !challenge) return `Domain ${p.domainId} already has this runtime config and status, so Settlement refuses the send.`
  return challenge ? delaysPending(p.domainId, challenges, frontierHeight) : null
}

/**
 * Why Settlement would refuse, or do more than, a due RegisterDomain
 * call, read from the domain's record and the pending challenges; null
 * when it would apply exactly the challenge. Null for other methods.
 */
export function executeProblem(
  method: TimedMethod,
  params: unknown,
  record: Pick<
    SettlementDomainInfo,
    'proposerPolicy' | 'finalityModel' | 'status' | 'withdrawalDelay' | 'runtimeUpgradeDelay'
  > | null,
  challenges: SettlementTimeChallenge[],
  frontierHeight: number
): string | null {
  if (method !== 'RegisterDomain') return null
  const p = params as RegisterDomainParams
  if (record === null) {
    return `The console has not read domain ${p.domainId}'s record, so it cannot check what Settlement compares.`
  }
  // The hash of a due proposal covers the rest of the identity.
  for (const field of ['proposerPolicy', 'finalityModel'] as const) {
    if (p[field] !== record[field]) {
      return `${field} ${p[field]} differs from the stored ${record[field]}. Settlement refuses the call.`
    }
  }
  for (const field of ['withdrawalDelay', 'runtimeUpgradeDelay'] as const) {
    if (p[field] !== BigInt(record[field])) {
      return `${field} ${p[field]} differs from the domain's ${record[field]}. Settlement refuses the call; the domain's delays changed since the proposal.`
    }
  }
  const pending = delaysPending(p.domainId, challenges, frontierHeight)
  if (pending) return pending
  if (p.status !== record.status) {
    return `Status ${p.status} differs from the domain's status ${record.status}. Settlement applies a status change at once, outside the challenge. Enter ${record.status} to execute only the pending change, and send the status change on its own.`
  }
  return null
}
