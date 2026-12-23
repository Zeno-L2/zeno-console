import { computed, ref, shallowRef, unref } from 'vue'
import type { MaybeRef, Ref } from 'vue'
import { StaleAnswerError, parseInterface } from 'zeno-client'
import type { ContractFeatures, ContractInterface, ContractView, DomainStatus, ReadAnswer, TagName } from 'zeno-client'
import { GatewayService } from '../gateway-service'
import { ContractRegistryService } from '../contract-registry-service'
import type { RegisteredContract } from '../contract-registry-service'
import { InterfaceResolver } from '../interface-resolver'
import { answerOf, isFailedCheck, verificationState } from '../verification'
import type { Check, Checked } from '../verification'

export interface UseContractOptions {
  /** The domain to read. */
  domainId: MaybeRef<number>
  /** The domain status for the badge. */
  domainStatus: Ref<DomainStatus | null>
}

/** One contract: its verified view, its interface and its module. */
export function useContract(contractId: MaybeRef<string>, options: UseContractOptions) {
  const gateway = GatewayService.getInstance()
  const registry = ContractRegistryService.getInstance()

  const tag = ref<TagName>('latest')
  /** The tag that answered. It differs from `tag` when `pending` fell back to `latest`. */
  const answeredTag = ref<TagName>('latest')
  const view = ref<Checked<ReadAnswer<ContractView>> | null>(null)
  /**
   * The tag the shown view was requested at; null before the first
   * load. A `pending` request answered from `latest` counts as
   * `pending`.
   */
  const viewTag = ref<TagName | null>(null)
  const registered = ref<RegisteredContract | null>(null)
  const isLoading = ref(false)
  const error = ref<string | null>(null)
  /** The error thrown by the last failed load, for callers that map its class. */
  const cause = shallowRef<unknown>(null)
  const failedCheck = ref(false)
  /**
   * The gateway answered from another L1 height than the node, so the
   * view is not checked yet.
   */
  const stale = ref(false)
  /**
   * The shown view's check; null while the last load failed its check
   * or was stale.
   */
  const viewCheck = computed<Check | null>(() =>
    failedCheck.value || stale.value ? null : (view.value?.check ?? null)
  )
  const features = ref<ContractFeatures | null>(null)
  const interfaceEncodings = ref<string[]>([])
  /** The interface known for a code hash, kept with that hash. */
  const knownIface = shallowRef<{ hash: string; iface: ContractInterface | null } | null>(null)

  const domainId = computed(() => unref(options.domainId))
  const id = computed(() => unref(contractId).toLowerCase())
  /**
   * The view's sourceCodeHash, lower case, once it is verified. Null
   * while the view was requested at another tag than `tag`, so no
   * interface of one tag's code serves a call at another tag.
   */
  const checkedCodeHash = computed<string | null>(() => {
    if (viewTag.value !== tag.value) return null
    if (verificationState({ check: viewCheck.value }) !== 'verified') return null
    return view.value?.result?.sourceCodeHash?.toLowerCase() ?? null
  })
  const exists = computed(() => view.value?.result?.codeHash != null)

  // Only the latest load may write state, so a slow read of an earlier id or tag cannot overwrite a newer one.
  let loadId = 0

  async function load() {
    const run = ++loadId
    isLoading.value = true
    error.value = null
    cause.value = null
    failedCheck.value = false
    stale.value = false
    const requested = tag.value
    try {
      const domain = domainId.value
      const saved = await registry.get(domain, id.value)
      if (run !== loadId) return
      registered.value = saved
      const contracts = await (await gateway.client()).contracts(domain)
      if (run !== loadId) return
      features.value = contracts.features
      interfaceEncodings.value = contracts.interfaceEncodings
      const { value, tag: used } = await gateway.withTagFallback(requested, (t) => contracts.contract(id.value, t))
      if (run !== loadId) return
      view.value = answerOf(value)
      viewTag.value = requested
      answeredTag.value = used as TagName
      const checkedHash = checkedCodeHash.value
      if (checkedHash) {
        const resolver = InterfaceResolver.getInstance()
        // The resolver reads the latest tag, so only a latest view
        // may replace its entry.
        const codeHash = view.value.result?.codeHash
        if (used === 'latest') resolver.observe(domain, id.value, checkedHash, codeHash, view.value.batchId)
        const known = (await resolver.byCodeHash()).get(checkedHash)
        if (run !== loadId) return
        knownIface.value = { hash: checkedHash, iface: known ?? null }
        if (codeHash && iface.value) await resolver.keep(codeHash, iface.value)
      }
    } catch (err) {
      if (run !== loadId) return
      if (err instanceof StaleAnswerError) {
        stale.value = true
        return
      }
      failedCheck.value = isFailedCheck(err)
      cause.value = err
      error.value = err instanceof Error ? err.message : 'The contract could not be read.'
    } finally {
      if (run === loadId) isLoading.value = false
    }
  }

  /** Fetches the module, which the client checks against its `code_hash`, and offers it as a download. */
  async function downloadModule(): Promise<void> {
    const sourceCodeHash = view.value?.result?.sourceCodeHash
    if (!sourceCodeHash) throw new Error('The contract has no module to download.')
    const contracts = await (await gateway.client()).contracts(domainId.value)
    const { module } = await contracts.module(sourceCodeHash)
    const url = URL.createObjectURL(new Blob([module as BlobPart], { type: 'application/wasm' }))
    const link = document.createElement('a')
    link.href = url
    link.download = `${sourceCodeHash}.wasm`
    link.click()
    URL.revokeObjectURL(url)
  }

  /** Stores an interface file for the contract after checking its `code_hash`. */
  async function importInterface(file: File): Promise<void> {
    if (!view.value?.result?.sourceCodeHash) throw new Error('Load the contract first.')
    const sourceCodeHash = checkedCodeHash.value
    if (!sourceCodeHash) {
      throw new Error(
        "The console has not checked this contract's code hash against Settlement yet, so it cannot bind an interface to it. Try again once the contract's batch is checked."
      )
    }
    const codeHash = view.value.result.codeHash
    const iface = parseInterface(JSON.parse(await file.text()))
    registered.value = await registry.setInterface(domainId.value, id.value, iface, sourceCodeHash)
    if (codeHash) await InterfaceResolver.getInstance().keep(codeHash, iface)
  }

  /** Adds the contract to the local registry. */
  async function register(name?: string) {
    registered.value = await registry.add({
      contractId: id.value,
      domainId: domainId.value,
      name,
      sourceCodeHash: view.value?.result?.sourceCodeHash ?? undefined,
    })
  }

  const domainStatus = options.domainStatus
  /** The interface known for the checked hash; null if unchecked. */
  const codeIface = computed(() =>
    knownIface.value && knownIface.value.hash === checkedCodeHash.value ? knownIface.value.iface : null
  )
  /** The saved interface, while its code_hash is the checked hash. */
  const savedIface = computed(() => {
    const saved = registered.value?.iface
    return saved && checkedCodeHash.value && saved.code_hash.toLowerCase() === checkedCodeHash.value ? saved : null
  })
  const iface = computed(() => savedIface.value ?? codeIface.value)
  /**
   * Where `iface` comes from: saved for this contract, or known for
   * the code it runs. A saved interface of another module is `stale`,
   * and one met before the code hash is checked is `unchecked`;
   * neither is used.
   */
  const ifaceSource = computed<'saved' | 'code' | 'stale' | 'unchecked' | null>(() => {
    if (savedIface.value) return 'saved'
    if (registered.value?.iface) return checkedCodeHash.value ? 'stale' : 'unchecked'
    return codeIface.value ? 'code' : null
  })

  return { id, domainId, features, interfaceEncodings, iface, ifaceSource, checkedCodeHash, tag, answeredTag, view, viewTag, registered, exists, isLoading, error, cause, failedCheck, stale, viewCheck, domainStatus, load, downloadModule, importInterface, register }
}
