// Model field for the AI editor: a text input backed by a searchable, sortable catalog.
//
// Why a feature-local component instead of extending components/ui/select.tsx:
// an OpenRouter catalog has ~470 entries with per-model metadata, while the shared
// Select is a deliberately minimal control used elsewhere. The field needs chips, typed
// custom ids, search, sorting, price readouts, and keyboard navigation that no other Select
// consumer asks for.
//
// Two meanings share the control. A new service collects several models, so the field is a tag
// input: Enter or a comma commits the typed id as a chip. An existing card holds exactly one
// model, so the field is a plain text input whose text is the model; chips for a single value
// would only add a second row of padding. The field is always a combobox: even before the
// catalog arrives (or when loading failed) the arrow opens the panel with the curated
// recommendations and an explanation of what is missing. Once the catalog is loaded the typed
// text filters it, a click or Enter toggles a row, and an id the provider does not list can
// still be added as typed; in plain mode picking a row replaces the text.
// The list is a body portal; focus never leaves the input, so rows and header buttons swallow
// mousedown instead of taking focus.
//
// Escape routing note: Escape is handled by usePopover. Its window-capture listener runs before
// the parent Modal's document-capture listener (components/ui/modal.tsx) and participates in the
// shared popover layer stack, so Escape closes only this list and returns focus to the input.

import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, ChevronDown, Crown, Loader2, Plus, RefreshCw, X } from 'lucide-react'
import { usePopover } from '@/hooks/usePopover'
import { useT } from '@/i18n/useT'
import { cn } from '@/lib/utils'
import type { RemoteModel } from '@/services/settings/aiProviderCatalog'

export type ModelSort = 'name' | 'priceAsc' | 'priceDesc'

// Room the list wants below the field before it considers opening above; the list never grows past the cap.
const LIST_PLACEMENT = { kind: 'list', preferredSpace: 320, maxHeight: 360 } as const

/** Stable default so memoized derivations do not invalidate on every render when no recommendations are passed. */
const NO_RECOMMENDED: string[] = []

/** The display name shown for a model: its trimmed name, or the id as fallback. */
function displayName(model: RemoteModel): string {
  return model.name?.trim() || model.id
}

function knownPrice(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** Case-insensitive text comparison; the sort input order is stable for equal keys. */
function compareText(a: string, b: string): number {
  const left = a.toLowerCase()
  const right = b.toLowerCase()
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

/** Name order: display name (fallback id) first, id as the tiebreaker. */
function compareByName(a: RemoteModel, b: RemoteModel): number {
  return compareText(displayName(a), displayName(b)) || compareText(a.id, b.id)
}

/**
 * Price order by output price in the given direction: it is the larger tariff and it also
 * bills reasoning tokens, so it tracks the real cost better than the input price.
 * Entries without a known output price stay last in both directions — the comparator is
 * not inverted, so unknown prices never float to the top when the direction flips.
 * Ties fall back to names.
 */
function compareByPrice(a: RemoteModel, b: RemoteModel, direction: 1 | -1): number {
  const left = knownPrice(a.output_price_per_million)
  const right = knownPrice(b.output_price_per_million)
  if (left !== undefined && right !== undefined) {
    if (left !== right) return (left - right) * direction
  } else if (left !== undefined || right !== undefined) {
    return left !== undefined ? -1 : 1
  }
  return compareByName(a, b)
}

/** Pure, stable sorting for the picker list. */
export function sortModels(models: RemoteModel[], sort: ModelSort): RemoteModel[] {
  const out = [...models]
  if (sort === 'name') {
    out.sort(compareByName)
  } else {
    const direction = sort === 'priceAsc' ? 1 : -1
    out.sort((a, b) => compareByPrice(a, b, direction))
  }
  return out
}

/** Case-insensitive substring filter against the display name and the id. */
export function filterModels(models: RemoteModel[], query: string): RemoteModel[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return models
  return models.filter(
    (model) => displayName(model).toLowerCase().includes(needle) || model.id.toLowerCase().includes(needle),
  )
}

/**
 * Splits the pool into the pinned recommendation section and the scrollable catalog remainder.
 * An empty search pins the curated rows and excludes them from the catalog; a search must cover
 * the whole pool, so nothing is pinned. Shared by rendering and keyboard navigation so both
 * always see the same rows in the same order.
 */
function partitionCatalogRows(
  pool: RemoteModel[],
  recommended: RemoteModel[],
  search: string,
  sort: ModelSort,
): { pinned: RemoteModel[]; catalogRows: RemoteModel[] } {
  const pinned = search.trim() === '' ? recommended : []
  const pinnedIds = new Set(pinned.map((model) => model.id))
  const catalogRows = sortModels(filterModels(pool, search), sort)
    .filter((model) => !pinnedIds.has(model.id))
  return { pinned, catalogRows }
}

/**
 * A USD amount per million tokens, without the unit (the legend and tooltip carry it).
 * Minimum two decimals; sub-cent prices get six decimals with trailing zeros stripped,
 * and never scientific notation.
 */
export function formatUsd(value: number): string {
  if (value === 0) return '$0.00'
  if (value >= 0.01) return `$${value.toFixed(2)}`
  return `$${value.toFixed(6).replace(/0+$/, '')}`
}

/** One side of a price pair; an em dash stands for a price the provider did not report. */
function formatPriceOrDash(value: number | undefined): string {
  return value === undefined ? '—' : formatUsd(value)
}

export type PriceLabel = { kind: 'none' } | { kind: 'free' } | { kind: 'price'; input: string; output: string }

/**
 * Price shown on one row. Neither price known -> nothing; both prices exactly zero ->
 * "Free"; otherwise the input and output amounts, each already formatted. Translating
 * the result is the component's job.
 */
export function priceLabel(model: RemoteModel): PriceLabel {
  const input = knownPrice(model.input_price_per_million)
  const output = knownPrice(model.output_price_per_million)
  if (input === undefined && output === undefined) return { kind: 'none' }
  if (input === 0 && output === 0) return { kind: 'free' }
  return { kind: 'price', input: formatPriceOrDash(input), output: formatPriceOrDash(output) }
}

export interface ModelPickerProps {
  /** Fetched catalog. Empty while it is loading, unavailable, or not requested yet. */
  models: RemoteModel[]
  /** Catalog state: 'loading' spins the field, 'error' adds the retry row under it. */
  status?: 'idle' | 'loading' | 'ready' | 'error'
  /** Friendly text of the failed load, kept as the retry row's tooltip. */
  error?: string | null
  /** Why there is no catalog yet, shown inside the open panel. */
  hint?: string
  /** Reloads the catalog (header refresh and retry row). */
  onRefresh?: () => void
  /** Whether the endpoint and credentials currently allow a refresh. */
  canRefresh?: boolean
  /** Tag mode only: the chosen model ids, shown as chips inside the field. */
  value: string[]
  /** Tag mode: several models may be chosen. Otherwise the field is plain text holding the one model. */
  multiple?: boolean
  /** Tag mode: a model was committed. Plain mode: a catalog row was picked, so the text becomes this id. */
  onAdd: (id: string) => void
  /** Tag mode only: a chip was removed. */
  onRemove: (id: string) => void
  /** The text in the input. Owned by the parent so unfinished input counts as an unsaved change. */
  inputValue: string
  onInputChange: (text: string) => void
  /** Id of the text input, so a visible <label htmlFor> reaches the control. */
  inputId?: string
  /**
   * Element whose box the list matches instead of the field's own. The field often shares a row with a
   * button, and a list as narrow as the field cuts model names and ids off.
   */
  anchorRef?: RefObject<HTMLElement | null>
  /** Curated ids shown in a pinned section above the catalog. Never a replacement for the catalog. */
  recommended?: string[]
  placeholder?: string
  disabled?: boolean
}

export function ModelPicker({
  models,
  status,
  error = null,
  hint,
  onRefresh,
  canRefresh = false,
  value,
  multiple = false,
  onAdd,
  onRemove,
  inputValue,
  onInputChange,
  inputId,
  anchorRef,
  recommended = NO_RECOMMENDED,
  placeholder,
  disabled = false,
}: ModelPickerProps) {
  const t = useT()
  const listId = useId()
  const [isOpen, setIsOpen] = useState(false)
  const [preferredSort, setPreferredSort] = useState<ModelSort>('name')
  const [activeIndex, setActiveIndex] = useState(0)
  /** Plain mode: the text is the current model, so it only filters the list once the user edits it. */
  const [typedSinceOpen, setTypedSinceOpen] = useState(false)
  const fieldRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  /** Attached only to the keyboard-highlighted row, so the effect below can find it. */
  const activeRowRef = useRef<HTMLButtonElement | null>(null)
  /** Set when the panel opens: the first scroll centers the row, later ones only reveal it. */
  const centerActiveRowRef = useRef(false)

  const catalogStatus = status ?? (models.length > 0 ? 'ready' : 'idle')
  const loading = catalogStatus === 'loading'
  const hasCatalog = models.length > 0
  // Price sorting needs the loaded catalog to carry at least one known output price, because that is
  // exactly the key compareByPrice sorts by. It is checked against the whole catalog rather than the
  // filtered rows so the header does not flicker while typing. Until prices arrive, the user's
  // preferred direction is kept but not applied (effectiveSort), so it comes back if the catalog
  // reloads with prices in the same mounted picker.
  const hasPriceSort = models.some((model) => knownPrice(model.output_price_per_million) !== undefined)
  const hasAnyPrice = models.some((model) =>
    knownPrice(model.input_price_per_million) !== undefined
    || knownPrice(model.output_price_per_million) !== undefined)
  const effectiveSort: ModelSort = hasPriceSort ? preferredSort : 'name'
  const typed = inputValue.trim()
  const filterText = multiple || typedSinceOpen ? inputValue : ''

  const recommendedModels = useMemo(() => {
    const seen = new Set<string>()
    const rows: RemoteModel[] = []
    for (const id of recommended) {
      if (!id || seen.has(id)) continue
      seen.add(id)
      rows.push(models.find((model) => model.id === id) ?? { id })
    }
    return rows
  }, [models, recommended])

  /**
   * Everything searchable: the loaded catalog plus curated ids the endpoint did not return. Before
   * a key is entered the catalog is empty and only the recommendations are searchable.
   */
  const pickerModels = useMemo(() => {
    if (recommendedModels.length === 0) return models
    const known = new Set(models.map((model) => model.id))
    const extra = recommendedModels.filter((model) => !known.has(model.id))
    return extra.length > 0 ? [...models, ...extra] : models
  }, [models, recommendedModels])

  /**
   * One partition for both rendering and keyboard navigation. Memoized so the scroll effect does
   * not rerun (and yank the list back to the highlighted row) when an unrelated prop re-renders
   * the picker.
   */
  const { pinned, catalogRows } = useMemo(
    () => partitionCatalogRows(pickerModels, recommendedModels, filterText, effectiveSort),
    [pickerModels, recommendedModels, filterText, effectiveSort],
  )
  const navigationModels = useMemo(() => [...pinned, ...catalogRows], [pinned, catalogRows])
  /** The rows to mark as chosen: the chips, or the text of the plain field. */
  const chosen = multiple ? value : typed ? [typed] : []
  /** Tag mode: typed text the catalog does not list (and that is not chosen yet) is offered as a last row. */
  const customId = multiple && typed && !pickerModels.some((model) => model.id === typed) && !value.includes(typed) ? typed : ''
  const optionCount = navigationModels.length + (customId ? 1 : 0)
  const highlightIndex = optionCount === 0 ? -1 : Math.min(activeIndex, optionCount - 1)
  const recommendedIds = new Set(recommendedModels.map((model) => model.id))
  const showList = optionCount > 0
  const showNoMatch = !showList && pickerModels.length > 0 && filterText.trim() !== ''
  // The retry row under the field always owns the failure text; the panel never repeats it.
  const panelHint = catalogStatus === 'error' ? undefined : hint
  const hasPanelContent = showList || showNoMatch || loading || Boolean(panelHint)
  const panelOpen = isOpen && !disabled && hasPanelContent
  // isOpen is the user's intent, panelOpen is what can actually render. When the panel loses all
  // content (a reload fails with no list) or the field is disabled, drop the intent; otherwise a
  // later successful retry would open the popup without a new click.
  useEffect(() => {
    if (isOpen && (disabled || !hasPanelContent)) setIsOpen(false)
  }, [isOpen, disabled, hasPanelContent])
  // triggerRef is the field alone: the anchor may be a wider row, and a mousedown on that row
  // outside the field must still close the list.
  const { panelRef, panelStyle, positioned } = usePopover({
    open: panelOpen,
    onDismiss: () => setIsOpen(false),
    anchorRef: anchorRef ?? fieldRef,
    triggerRef: fieldRef,
    returnFocusRef: inputRef,
    placement: LIST_PLACEMENT,
  })
  const panelVisible = panelOpen && positioned

  // Keeps the highlighted row inside the scrolled list: centered when the panel opens (so the
  // chosen model is visible at once), revealed with the least movement afterwards. The list is
  // scrolled by hand instead of scrollIntoView because that would also scroll the page behind the
  // dialog. Pinned recommendations sit outside the scroll container, so highlighting them must not
  // move the catalog. Depends on the panel's visibility flag, not on panelStyle: that object is
  // replaced on every re-measure and would drag the list back to the highlighted row.
  useLayoutEffect(() => {
    const list = listRef.current
    const row = activeRowRef.current
    if (!panelVisible || !list || !row) return
    if (!list.contains(row)) {
      centerActiveRowRef.current = false
      return
    }
    const rowTop = row.offsetTop
    const rowBottom = rowTop + row.offsetHeight
    if (centerActiveRowRef.current) {
      list.scrollTop = Math.max(0, rowTop - (list.clientHeight - row.offsetHeight) / 2)
      centerActiveRowRef.current = false
    } else if (rowTop < list.scrollTop) {
      list.scrollTop = rowTop
    } else if (rowBottom > list.scrollTop + list.clientHeight) {
      list.scrollTop = rowBottom - list.clientHeight
    }
  }, [panelVisible, highlightIndex, catalogRows])

  /** Navigation order for a given search text: pinned recommendations first, then catalog rows. */
  function navigationRows(search: string): RemoteModel[] {
    const { pinned: pinnedRows, catalogRows: rest } = partitionCatalogRows(
      pickerModels,
      recommendedModels,
      search,
      effectiveSort,
    )
    return [...pinnedRows, ...rest]
  }

  /** Opens the panel; `centerOnChosen` puts the keyboard highlight (and the scroll) on the first chosen row. */
  function openPanel(centerOnChosen: boolean) {
    if (disabled || !hasPanelContent || panelOpen) return
    setTypedSinceOpen(false)
    if (centerOnChosen) {
      const rows = navigationRows(multiple ? inputValue : '')
      setActiveIndex(Math.max(0, rows.findIndex((model) => chosen.includes(model.id))))
      centerActiveRowRef.current = true
    }
    setIsOpen(true)
  }

  function togglePanel() {
    if (panelOpen) {
      setIsOpen(false)
      return
    }
    inputRef.current?.focus({ preventScroll: true })
    openPanel(true)
  }

  function handleInputChange(text: string) {
    onInputChange(text)
    setTypedSinceOpen(true)
    setActiveIndex(0)
    // Typing can create the "add typed id" row even when the previous render had nothing to show.
    // Otherwise never arm the panel while it cannot render, or a later catalog would pop it open.
    const canShowAfterEdit = hasPanelContent || (multiple && text.trim() !== '')
    if (!disabled) setIsOpen(canShowAfterEdit)
  }

  /** Tag mode: adds the typed text as a model id of its own, whether or not the catalog lists it. */
  function commitTyped() {
    if (!typed) return
    onAdd(typed)
    onInputChange('')
    setActiveIndex(0)
  }

  /** Chooses (or, in multiple mode, un-chooses) a catalog row. */
  function toggleModel(id: string) {
    if (!multiple) {
      onAdd(id)
      setTypedSinceOpen(false)
      setIsOpen(false)
      inputRef.current?.focus({ preventScroll: true })
      return
    }
    const cleared = inputValue !== ''
    onInputChange('')
    if (value.includes(id)) onRemove(id)
    else onAdd(id)
    // The panel stays open for the next pick. Clearing the filter swaps the list for the whole
    // catalog, so the touched row is found again and scrolled to; otherwise the list stays put.
    setActiveIndex(Math.max(0, navigationRows('').findIndex((model) => model.id === id)))
    centerActiveRowRef.current = cleared
  }

  function activateOption(index: number) {
    const model = navigationModels[index]
    if (model) toggleModel(model.id)
    else commitTyped()
  }

  function handleInputKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!panelOpen) {
        openPanel(true)
        return
      }
      if (optionCount === 0) return
      const step = event.key === 'ArrowDown' ? 1 : -1
      setActiveIndex((index) => (Math.min(index, optionCount - 1) + step + optionCount) % optionCount)
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      if (panelOpen && highlightIndex >= 0) activateOption(highlightIndex)
      else if (multiple) commitTyped()
      else setIsOpen(false)
      return
    }
    if (multiple && event.key === ',') {
      // A comma is never part of a model id, so it ends the name like Enter does.
      event.preventDefault()
      commitTyped()
      return
    }
    if (multiple && event.key === 'Backspace' && inputValue === '' && value.length > 0) {
      onRemove(value[value.length - 1])
      return
    }
    if (event.key === 'Tab') setIsOpen(false)
  }

  function priceTitle(model: RemoteModel): string | undefined {
    const input = knownPrice(model.input_price_per_million)
    const output = knownPrice(model.output_price_per_million)
    if (input === undefined && output === undefined) return undefined
    return t('ai.modelPriceTitle', {
      input: formatPriceOrDash(input),
      output: formatPriceOrDash(output),
    })
  }

  /** Rows keep the input focused: a mousedown that moved focus would close nothing but break typing. */
  const keepInputFocus = (event: { preventDefault: () => void }) => event.preventDefault()
  const rowId = (index: number) => `${listId}-row-${index}`
  const rowHeight = (model: RemoteModel) => (displayName(model) === model.id ? 'min-h-9' : 'min-h-[44px]')

  function renderRow(model: RemoteModel, index: number) {
    const price = priceLabel(model)
    const isSelected = chosen.includes(model.id)
    const oneLine = displayName(model) === model.id
    return (
      <button
        key={`${index}-${model.id}`}
        id={rowId(index)}
        ref={index === highlightIndex ? activeRowRef : undefined}
        type="button"
        role="option"
        tabIndex={-1}
        aria-selected={isSelected}
        onMouseDown={keepInputFocus}
        onClick={() => toggleModel(model.id)}
        className={cn(
          'relative flex w-full shrink-0 items-center gap-3 rounded-md pl-3.5 pr-3 text-left text-sm transition-colors',
          rowHeight(model),
          isSelected
            ? 'bg-primary/10 font-medium text-primary'
            : index === highlightIndex
              ? 'bg-accent'
              : 'hover:bg-accent',
        )}
      >
        {isSelected && <span aria-hidden className="absolute bottom-1.5 left-[3px] top-1.5 w-[3px] rounded-sm bg-primary" />}
        <span className={cn('min-w-0 flex-1', oneLine ? 'py-1' : 'py-0.5')}>
          <span className="flex items-center gap-1.5">
            <span className="truncate">{displayName(model)}</span>
            {recommendedIds.has(model.id) && (
              // The crown that already marks recommended local models and providers elsewhere in the app.
              <span
                role="img"
                className="inline-flex shrink-0 text-amber-500"
                title={t('local.recommended')}
                aria-label={t('local.recommended')}
              >
                <Crown className="h-3.5 w-3.5" aria-hidden />
              </span>
            )}
          </span>
          {!oneLine && (
            <span className="block truncate text-xs font-normal leading-4 text-muted-foreground">{model.id}</span>
          )}
        </span>
        {price.kind === 'free' && (
          <span className="shrink-0 text-[13px] font-normal text-success-strong" title={priceTitle(model)}>{t('ai.modelFree')}</span>
        )}
        {price.kind === 'price' && (
          <span
            className="shrink-0 whitespace-nowrap text-xs font-normal tabular-nums text-muted-foreground"
            title={priceTitle(model)}
          >
            {price.input} / {price.output}
          </span>
        )}
      </button>
    )
  }

  // Failure text lives only in the retry row under the field. The panel explains why the list is
  // not there yet (blocked or loading) and never duplicates the error.
  const emptyHint = !showList && !showNoMatch
    ? loading
      ? t('ai.modelLoading')
      : panelHint
    : undefined
  const footerHint = showList && !loading ? panelHint : undefined

  const dropdown = panelVisible ? createPortal(
    <div
      ref={panelRef}
      className="fixed z-[9999] flex flex-col overflow-hidden rounded-lg border border-border bg-popover shadow-xl"
      style={panelStyle}
    >
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-3 py-2 text-xs">
        {hasCatalog && (
          <span className="shrink-0 text-muted-foreground">{t('ai.modelCount', { count: models.length })}</span>
        )}
        {hasAnyPrice && (
          <span className="shrink-0 text-muted-foreground/80">{t('ai.modelPriceLegend')}</span>
        )}
        {hasPriceSort && (
          <div className="ml-auto flex items-center gap-1">
            <span className="text-muted-foreground">{t('ai.modelSortLabel')}</span>
            <div className="flex gap-0.5 rounded-md bg-input-bg p-0.5">
              {([
                { value: 'name', label: t('ai.modelSortName'), title: undefined },
                { value: 'priceAsc', label: t('ai.modelSortPriceAsc'), title: t('ai.modelSortPriceTitle') },
                { value: 'priceDesc', label: t('ai.modelSortPriceDesc'), title: t('ai.modelSortPriceTitle') },
              ] as const).map((option) => (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={effectiveSort === option.value}
                  title={option.title}
                  onMouseDown={keepInputFocus}
                  onClick={() => { setPreferredSort(option.value); setActiveIndex(0) }}
                  className={cn(
                    'h-6 rounded px-2.5 transition-colors',
                    effectiveSort === option.value ? 'bg-accent font-medium text-foreground' : 'text-muted-foreground hover:text-foreground',
                  )}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </div>
        )}
        {onRefresh && (
          <button
            type="button"
            aria-label={t('ai.modelRefresh')}
            title={error ?? undefined}
            disabled={!canRefresh || loading}
            onMouseDown={keepInputFocus}
            onClick={onRefresh}
            className={cn(
              'rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-50',
              !hasPriceSort && 'ml-auto',
            )}
          >
            <RefreshCw className={cn('h-3.5 w-3.5', loading && 'animate-spin')} aria-hidden />
          </button>
        )}
      </div>

      {showList ? (
        <>
          <div
            id={listId}
            role="listbox"
            aria-label={t('ai.model')}
            aria-multiselectable={multiple}
            className="flex min-h-0 flex-1 flex-col"
          >
            {pinned.length > 0 && (
              <div role="group" aria-label={t('ai.modelRecommended')} className="shrink-0 border-b border-border px-1.5 py-1">
                <div aria-hidden className="flex items-center gap-1 px-2 pb-0.5 pt-1 text-[11px] font-medium text-muted-foreground">
                  <Crown className="h-3 w-3 text-amber-500" />
                  {t('ai.modelRecommended')}
                </div>
                {pinned.map((model, index) => renderRow(model, index))}
              </div>
            )}

            <div
              ref={listRef}
              data-testid="model-picker-scroll"
              role="presentation"
              className="relative flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-1.5 pb-1.5 pt-1"
            >
              {catalogRows.map((model, index) => renderRow(model, pinned.length + index))}
              {customId && (
                <button
                  id={rowId(navigationModels.length)}
                  ref={navigationModels.length === highlightIndex ? activeRowRef : undefined}
                  type="button"
                  role="option"
                  tabIndex={-1}
                  aria-selected={false}
                  onMouseDown={keepInputFocus}
                  onClick={commitTyped}
                  className={cn(
                    'flex min-h-[36px] w-full shrink-0 items-center gap-2 rounded-md px-3.5 text-left text-sm transition-colors',
                    navigationModels.length === highlightIndex ? 'bg-accent' : 'hover:bg-accent',
                  )}
                >
                  <Plus className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="min-w-0 truncate">{t('ai.modelAddCustom', { model: customId })}</span>
                </button>
              )}
            </div>
          </div>
          {footerHint && (
            <div className="shrink-0 border-t border-border px-3 py-2 text-center text-xs text-muted-foreground">
              {footerHint}
            </div>
          )}
        </>
      ) : (
        <div className="px-3 py-6 text-center text-sm text-muted-foreground">
          {showNoMatch ? t('ai.modelNoMatch') : emptyHint}
        </div>
      )}
    </div>,
    document.body,
  ) : null

  // The panel is a sibling of the field, not a child: React synthetic events bubble through portals,
  // so a child panel would feed its own mousedown to the field's handler below.
  return (
    <>
      <div
        ref={fieldRef}
        aria-busy={loading || undefined}
        onMouseDown={(event) => {
          // Clicks on the padding or the chips' gaps focus the input; buttons and the input itself behave natively.
          const target = event.target as HTMLElement
          if (disabled || target === inputRef.current || target.closest('button')) return
          event.preventDefault()
          inputRef.current?.focus({ preventScroll: true })
          openPanel(true)
        }}
        className={cn(
          'flex w-full cursor-text items-center rounded-md border border-input-border bg-input-bg text-sm transition-colors',
          multiple ? 'min-h-9 flex-wrap gap-1.5 py-1 pl-2 pr-1' : 'h-9 pl-3 pr-1',
          'hover:border-muted-foreground/40 focus-within:border-input-focus-border focus-within:ring-2 focus-within:ring-input-focus-ring/20',
          disabled && 'cursor-not-allowed opacity-50',
        )}
      >
        {multiple && value.map((id) => (
          <span
            key={id}
            className="inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-secondary/50 py-0.5 pl-2 pr-1 text-xs"
          >
            <span className="truncate">{id}</span>
            <button
              type="button"
              disabled={disabled}
              onMouseDown={keepInputFocus}
              onClick={() => onRemove(id)}
              aria-label={t('ai.removeModel', { model: id })}
              className="rounded p-0.5 text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive-strong"
            >
              <X className="h-3 w-3" aria-hidden />
            </button>
          </span>
        ))}
        <input
          ref={inputRef}
          id={inputId}
          type="text"
          role="combobox"
          aria-expanded={panelOpen}
          aria-haspopup="listbox"
          aria-controls={panelOpen && showList ? listId : undefined}
          aria-autocomplete={hasCatalog ? 'list' : undefined}
          aria-activedescendant={panelOpen && highlightIndex >= 0 ? rowId(highlightIndex) : undefined}
          autoComplete="off"
          spellCheck={false}
          value={inputValue}
          disabled={disabled}
          placeholder={placeholder}
          onChange={(event) => handleInputChange(event.target.value)}
          onKeyDown={handleInputKeyDown}
          onClick={() => openPanel(true)}
          className={cn(
            'flex-1 bg-transparent text-sm text-foreground placeholder:text-input-placeholder focus:outline-none disabled:cursor-not-allowed',
            multiple ? 'min-w-[8rem] py-0.5' : 'min-w-0',
          )}
        />
        {loading && (
          <Loader2 className="ml-auto h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" aria-hidden />
        )}
        <button
          type="button"
          tabIndex={-1}
          disabled={disabled}
          aria-label={t('ai.modelListToggle')}
          aria-expanded={panelOpen}
          onMouseDown={keepInputFocus}
          onClick={togglePanel}
          className={cn(
            'shrink-0 rounded p-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground',
            !loading && 'ml-auto',
          )}
        >
          <ChevronDown className={cn('h-4 w-4 transition-transform', panelOpen && 'rotate-180')} aria-hidden />
        </button>
      </div>

      {catalogStatus === 'error' && (
        <div className="mt-1.5 flex items-start gap-1.5 text-xs text-warning-strong" role="status">
          <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
          <span className="min-w-0 flex-1">{t('ai.modelsUnavailable')}</span>
          {onRefresh && canRefresh && (
            <button
              type="button"
              onClick={onRefresh}
              aria-label={t('ai.modelRetry')}
              title={error ?? undefined}
              className="shrink-0 rounded p-0.5 transition-colors hover:bg-warning/10"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden />
            </button>
          )}
        </div>
      )}

      {dropdown}
    </>
  )
}
