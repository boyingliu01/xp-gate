// allow: SIZE_OK - browser half of the Delphi settings page; split would break the DSH client module contract.
/**
 * Delphi model configuration page — the plugin's browser half.
 *
 * Rendered by the DSH Web client from the Plugins page: open
 * **Plugins → @boyingliu01/dsh-plugin-xp-gate → tool-xp-gate → Configure**.
 *
 * Why hand-written CommonJS instead of tsdown: the DSH client module system
 * (`dsh-client-modules`) evaluates exactly this shape — one
 * `window.__ModuleLoader__.load({ id, factory })` call per package, receiving a
 * `require` that resolves the shared platform table (React, Cordis, primitives).
 * A bundler that adds a prelude or exports ESM would register nothing.
 *
 * Contract details worth stating, because a shipped third-party plugin got them
 * wrong and every save failed silently:
 *
 *  - settings writes are `{ op: 'set', path: [name], value }` (`SettingsPathOpView`),
 *    NOT `{ type, key, value }`
 *  - a row's configuration page is keyed `<package name>#<row id>`
 *  - `plugins.item` belongs to the official settings pages, so this registers only
 *    `plugins.row.config`
 *
 * The page cannot import the plugin's host code: `src/delphi.ts` and friends import
 * `node:fs` and `@deepseek-ai/dsh-llm`, neither of which the browser has. The one
 * rule it must agree with — three distinct models — is therefore re-applied here
 * from the same three-seat invariant, and the Host re-checks it on every review
 * run (`seatsFromSettings`), so a disagreement can never leak money.
 */
window.__ModuleLoader__.load({
  id: '@boyingliu01/dsh-plugin-xp-gate',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    /** Defaults mirrored from the Host's delphi-defaults.ts; parity is tested in client.test.ts. */
    const SEAT_COUNT_DEFAULT = 3;
    const DEFAULT_THRESHOLD_PERCENT = 90;
    const DEFAULT_MAX_ROUNDS = 5;
    /** Shared style tokens for the configuration page. */
    const STYLE_SPACING_TIGHT = 4;
    const STYLE_SPACING = 8;
    const STYLE_SPACING_WIDE = 12;
    const STYLE_FONT_SIZE_HINT = 11;
    const STYLE_FONT_SIZE_SMALL = 12;
    const STYLE_FONT_SIZE_BODY = 13;
    const STYLE_BORDER_RADIUS = 8;
    const STYLE_SELECT_MAX_WIDTH = 260;
    const SAVING_OPACITY = 0.6;

    /** Plugin package name, and the Loader row id its bundle patch declares. */
    var PKG = '@boyingliu01/dsh-plugin-xp-gate'
    var ROW_ID = 'tool-xp-gate'
    /** The settings namespace is the row id: DSH keys a served form by entry id. */
    var NS = ROW_ID
    /** Dictionary namespace owned by this page. */
    var LOCALE_NS = 'xp-gate-delphi'

    var React = require('react')

    /** Exactly three seats, matching the Delphi invariant the Host enforces. */
    var SEAT_COUNT = SEAT_COUNT_DEFAULT
    /** The roles xp-gate writes into `.delphi-config.json`; kept as the defaults. */
    var DEFAULT_ROLES = ['architecture', 'technical', 'security']

    var en = {
      summary: 'Choose the three Delphi reviewer models. Saving here overrides .delphi-config.json.',
      seats: 'Reviewer seats',
      seatsHint: 'Exactly three distinct models. A repeated model, or a model shared with another seat, is rejected before any request is sent.',
      seat: 'Seat {n}',
      role: 'Role',
      model: 'Model',
      pickModel: 'Choose from configured providers',
      gateway: 'Gateway',
      gatewayHint: 'OpenAI-compatible base URL, e.g. https://host/gpt-proxy. All seats share it.',
      apiKey: 'API key reference',
      apiKeyHint: 'A credential reference such as ${WHALECLOUD_API_KEY}. A literal key is refused: it would be written to the profile file.',
      consensus: 'Consensus',
      threshold: 'Approval threshold (%)',
      maxRounds: 'Maximum rounds',
      catalogLoading: 'Loading models…',
      catalogFailed: 'Could not load the model catalog.',
      catalogUnavailable: 'No providers configured; type model ids directly.',
      invalid: 'The three seats need three distinct, non-empty models.',
      invalidGateway: 'A gateway URL is required when seats are configured.',
      save: 'Save',
      saving: 'Saving…',
      saveFailed: 'The Host did not accept these values.',
      readOnly: 'This deployment stores settings read-only.',
      unavailable: 'This plugin is not loaded, so it cannot be configured right now.',
      fallbackNote: 'No seats saved here yet, so reviews use .delphi-config.json.',
      activeModels: 'Active Delphi models',
      activeModelsHint: 'Read-only. The source that wins right now is listed first.',
      providers: 'Providers',
      providersHint: 'Each seat uses its own provider gateway and credential reference. Models from one provider share one block.',
      provider: 'Provider',
      providerLabel: 'Provider: {name}',
      invalidProvider: 'Each seat needs a provider. Pick a model from the configured-provider list, or keep the provider already selected.',
      sourceSettings: 'Source: this page (overrides .delphi-config.json)',
      sourceFile: 'Source: .delphi-config.json',
      sourceNone: 'Source: none — no Delphi seats are configured yet.',
      seatNone: '(not set)',
      routingUnverified: 'gateway routing not observed',
    }

    var zh = {
      summary: '选择三个 Delphi 评审模型。在此保存会覆盖 .delphi-config.json。',
      seats: '评审席位',
      seatsHint: '必须恰好三个互不相同的模型。重复或与其它席位相同，会在发出任何请求之前被拒绝。',
      seat: '席位 {n}',
      role: '角色',
      model: '模型',
      pickModel: '从已配置的提供方选择',
      gateway: '网关',
      gatewayHint: 'OpenAI 兼容的 base URL，例如 https://host/gpt-proxy。三个席位共用。',
      apiKey: '密钥引用',
      apiKeyHint: '使用凭据引用，如 ${WHALECLOUD_API_KEY}。拒绝明文密钥——它会写进 profile 文件。',
      consensus: '共识',
      threshold: '通过阈值（%）',
      maxRounds: '最大轮次',
      catalogLoading: '正在加载模型…',
      catalogFailed: '无法加载模型目录。',
      catalogUnavailable: '未配置提供方，请直接填写模型 ID。',
      invalid: '三个席位需要三个互不相同的非空模型。',
      invalidGateway: '配置了席位就必填网关地址。',
      save: '保存',
      saving: '保存中…',
      saveFailed: '宿主未接受这些值。',
      readOnly: '本部署的设置是只读的。',
      unavailable: '插件未加载，暂时无法配置。',
      fallbackNote: '这里还没有保存席位上，评审仍使用 .delphi-config.json。',
      activeModels: '当前 Delphi 使用的模型',
      activeModelsHint: '只读展示。实际生效的来源排在最前。',
      providers: '提供方',
      providersHint: '每个席位使用自己的提供方网关和密钥引用；来自同一提供方的模型共用一个提供方块。',
      provider: '提供方',
      providerLabel: '提供方：{name}',
      invalidProvider: '每个席位都需要选择提供方。请从“从已配置的提供方选择”里选模型，或保留已选的提供方。',
      sourceSettings: '来源：本页配置（覆盖 .delphi-config.json）',
      sourceFile: '来源：.delphi-config.json',
      sourceNone: '来源：无 —— 目前还没有配置 Delphi 席位。',
      seatNone: '（未设置）',
      routingUnverified: '网关路由未观测',
    }

    /** The active locale's BCP-47 tag, read defensively: a missing API is not an error. */
    function activeLocale(ctx) {
      try {
        var snap = ctx && ctx.locale && ctx.locale.getSnapshot ? ctx.locale.getSnapshot() : null
        if (snap && typeof snap.active === 'string') return snap.active
      } catch (error) {
        console.warn('[xp-gate] locale read failed', error && error.message)
      }
      return ''
    }

    /** Pick the dictionary for the active locale, defaulting to English. */
    function translator(ctx) {
      var dict = activeLocale(ctx).indexOf('zh') === 0 ? zh : en
      return function t(key, params) {
        var text = dict[key] !== undefined ? dict[key] : en[key] !== undefined ? en[key] : key
        if (params) {
          Object.keys(params).forEach(function (name) {
            text = text.split('{' + name + '}').join(String(params[name]))
          })
        }
        return text
      }
    }

    /** One provider group from the Host's catalog, in the shape the select renders. */
    function catalogGroup(group) {
      var models = (group.models || []).map(function (model) { return model.id })
      return { provider: group.id, providerName: group.name, models: models }
    }

    /** The Host's model-catalog remote, or null when unreachable. */
    function catalogSession(ctx) {
      if (!ctx || !ctx.remote || !ctx.remote.models || typeof ctx.remote.models.catalog !== 'function') return null
      return ctx.remote.models
    }

    /** Start the model-catalog request, or null when the Host exposes no models remote. */
    function catalogRequest(ctx) {
      var models = catalogSession(ctx)
      if (!models) return null
      return Promise.resolve().then(function () { return models.catalog() })
    }

    /** First non-empty string among candidate keys in one plain object. */
    function firstString(object, keys) {
      if (!object || typeof object !== 'object') return ''
      for (var i = 0; i < keys.length; i++) {
        var value = object[keys[i]]
        if (typeof value === 'string' && value.trim() !== '') return value.trim()
      }
      return ''
    }

    /** Read the provider profile a configurable-provider entry describes. */
    function providerProfile(entry, namespaces) {
      var namespace = null
      for (var i = 0; i < namespaces.length; i++) {
        if (namespaces[i] && namespaces[i].ns === entry.settingsNs) { namespace = namespaces[i]; break }
      }
      if (!namespace) return null
      var value = namespace.value
      var path = Array.isArray(entry.settingsPath) ? entry.settingsPath : []
      for (var j = 0; j < path.length; j++) {
        if (value === null || typeof value !== 'object') return null
        value = value[path[j]]
      }
      return value !== null && typeof value === 'object' ? value : null
    }

    /**
     * Gateway + credential reference for one DSH provider route.
     *
     * DSH gateway base URLs use the pi-ai convention and end in `/v1`; the
     * Delphi transport appends `/v1/chat/completions` itself, so one trailing
     * `/v1` is removed. A profile without a base URL falls back to the adapter's
     * declared default endpoint.
     */
    function providerConnection(entry, namespaces) {
      var profile = providerProfile(entry, namespaces) || {}
      var rawBase = firstString(profile, ['baseURL', 'baseUrl', 'base_url']) ||
        (typeof entry.defaultBaseURL === 'string' ? entry.defaultBaseURL.trim() : '')
      var baseUrl = rawBase.replace(/\/+$/, '')
      if (/\/v1$/.test(baseUrl)) baseUrl = baseUrl.slice(0, -3)
      var apiKey = ''
      var apiKeyEnv = firstString(profile, ['apiKeyEnv', 'api_key_env'])
      if (apiKeyEnv) {
        apiKey = '${' + apiKeyEnv + '}'
      } else {
        var rawKey = firstString(profile, ['apiKey', 'api_key'])
        if (rawKey.indexOf('${') === 0 || rawKey.indexOf('{env:') === 0) apiKey = rawKey
      }
      return { baseUrl: baseUrl, apiKey: apiKey }
    }

    /** Fetch the configurable-provider directory used for gateway auto-fill. */
    function providerDirectoryRequest(ctx) {
      if (!ctx || !ctx.remote || !ctx.remote.llm || typeof ctx.remote.llm.listConfigurableProviders !== 'function') return null
      return Promise.resolve().then(function () { return ctx.remote.llm.listConfigurableProviders() })
    }

    /** Resolve the current settings namespaces after the shared mirror is ready. */
    function settingsNamespaces(ctx) {
      if (!ctx || !ctx.configForms || typeof ctx.configForms.describe !== 'function') return Promise.resolve([])
      var face = ctx.configForms.describe()
      if (!face) return Promise.resolve([])
      var ready = typeof face.ensure === 'function' ? face.ensure() : undefined
      return Promise.resolve(ready).then(function () {
        var snapshot = typeof face.getSnapshot === 'function' ? face.getSnapshot() : null
        var view = snapshot && snapshot.view
        return view && Array.isArray(view.namespaces) ? view.namespaces : []
      }).catch(function () { return [] })
    }

    /** Attach each catalog group's gateway/credential reference from DSH settings. */
    function enrichCatalogs(groups, directory, namespaces) {
      return groups.map(function (group) {
        var entry = null
        for (var i = 0; i < directory.length; i++) {
          if (directory[i] && directory[i].provider === group.provider) { entry = directory[i]; break }
        }
        if (!entry) return group
        var connection = providerConnection(entry, namespaces)
        return {
          provider: group.provider,
          providerName: group.providerName,
          models: group.models,
          baseUrl: connection.baseUrl,
          apiKey: connection.apiKey,
        }
      })
    }

    /**
     * The non-empty provider groups a catalog response offers, or null on failure.
     *
     * Grouping here rather than in the effect keeps the promise handler a
     * two-branch decision: one shape or an error.
     */
    function healthyCatalogGroups(response) {
      if (!response || !response.ok) return null
      var groups = (response.value.groups || []).map(catalogGroup)
      return groups.filter(function (group) { return group.models.length > 0 })
    }

    /**
     * Build the editable draft from the Host's accepted values.
     *
     * Lives outside the component on purpose: the page's effect has to stay a
     * subscription, not a place where six defaulting ternaries live.
     */
    function providersFrom(raw) {
      var providers = {}
      if (!raw || typeof raw !== 'object') return providers
      Object.keys(raw).forEach(function (name) {
        var entry = raw[name] || {}
        providers[name] = {
          baseUrl: typeof entry.baseUrl === 'string' ? entry.baseUrl : '',
          apiKey: typeof entry.apiKey === 'string' ? entry.apiKey : '',
        }
      })
      return providers
    }

    function draftFrom(value) {
      var delphi = (value && value.delphi) || {}
      var providers = providersFrom(delphi.providers)
      var legacyBase = typeof delphi.baseUrl === 'string' ? delphi.baseUrl : ''
      var legacyKey = typeof delphi.apiKey === 'string' ? delphi.apiKey : ''
      var hasLegacy = legacyBase.trim() !== '' || legacyKey.trim() !== ''
      var seats = seatsOf(delphi)
      if (hasLegacy) {
        seats = seats.map(function (seat) {
          return seat.provider ? seat : { role: seat.role, model: seat.model, provider: 'default' }
        })
        if (!providers.default) providers.default = { baseUrl: legacyBase, apiKey: legacyKey }
      }
      return {
        seats: seats,
        providers: providers,
        thresholdPercent: typeof delphi.thresholdPercent === 'number' ? delphi.thresholdPercent : DEFAULT_THRESHOLD_PERCENT,
        maxRounds: typeof delphi.maxRounds === 'number' ? delphi.maxRounds : DEFAULT_MAX_ROUNDS,
      }
    }

    /** One draft seat: the stored strings, with the role defaulting to this seat's slot. */
    function draftSeat(stored, index) {
      var seat = stored || {}
      var role = typeof seat.role === 'string' && seat.role ? seat.role : DEFAULT_ROLES[index]
      return {
        role: role,
        model: typeof seat.model === 'string' ? seat.model : '',
        provider: typeof seat.provider === 'string' ? seat.provider : '',
      }
    }

    /** Read a seat list from the section value, always returning exactly three drafts. */
    function seatsOf(value) {
      var stored = value && Array.isArray(value.seats) ? value.seats : []
      var seats = []
      for (var i = 0; i < SEAT_COUNT; i++) seats.push(draftSeat(stored[i], i))
      return seats
    }

    /**
     * The read-only "which models does Delphi actually use" projection.
     *
     * The browser bundle has no Host tool channel, so this is derived from the
     * settings snapshot the page already holds: the plugin's `delphi` section when
     * the operator saved seats there, otherwise the project's `.delphi-config.json`
     * (read on the Host and served by settings.describe). The Host re-checks seats
     * on every run; this view only reports what will be tried.
     *
     * `null` means no source could be determined — shown as "not set", never as
     * a green row, because an empty answer must not look like a configured one.
     */
    function activeModelsOf(value) {
      var delphi = (value && value.delphi) || {}
      // Deliberately NOT a copy of the Host policy (review AR-02): the Host
      // resolves the winning source server-side and publishes it as `active`;
      // this side only decides what to DISPLAY when the two disagree. The seats
      // typed on this page win because they are the field the review reads, so
      // showing them cannot misreport what a review will use (SEC-01).
      var stored = Array.isArray(delphi.seats) ? delphi.seats : []
      var fromSettings = stored.some(function (seat) { return (seat && seat.model || '').trim() !== '' })
      if (fromSettings) return { source: 'settings', seats: stored.map(normalizeActiveSeat) }
      // No seats saved here: show the Host snapshot of .delphi-config.json.
      var active = delphi.active || (value && value.delphiActive)
      if (active && Array.isArray(active.seats) && active.seats.length > 0) {
        return {
          source: active.source === 'file' ? 'file' : 'settings',
          seats: active.seats.map(normalizeActiveSeat),
        }
      }
      return null
    }

    /** One display seat: role, model, and provider, trimmed and never null. */
    function normalizeActiveSeat(seat, index) {
      var stored = seat || {}
      return {
        role: typeof stored.role === 'string' && stored.role ? stored.role : DEFAULT_ROLES[index],
        model: typeof stored.model === 'string' ? stored.model.trim() : '',
        provider: typeof stored.provider === 'string' ? stored.provider.trim() : '',
      }
    }

    /** Every distinctness/provider rule the Host will re-check, applied to the draft. */
    function validationError(seats, providers) {
      var models = seats.map(function (seat) {
        return ((seat && seat.model) || '').trim()
      })
      if (models.some(function (m) { return m === '' })) return 'empty'
      var unique = models.filter(function (m, i) { return models.indexOf(m) === i })
      if (unique.length !== SEAT_COUNT) return 'duplicate'
      for (var i = 0; i < seats.length; i++) {
        var providerName = typeof seats[i].provider === 'string' ? seats[i].provider.trim() : ''
        if (providerName === '') return 'provider'
        var provider = providers && providers[providerName]
        if (!provider || !String(provider.baseUrl || '').trim()) return 'gateway'
      }
      return ''
    }

    /** Build the ordered `mutate` operations one save sends. */
    function saveOperations(draft) {
      var seats = draft.seats.map(function (seat, index) {
        return {
          role: (seat.role || DEFAULT_ROLES[index]).trim(),
          provider: (seat.provider || '').trim(),
          model: (seat.model || '').trim(),
        }
      })
      var providers = {}
      seats.forEach(function (seat) {
        var entry = seat.provider && draft.providers ? draft.providers[seat.provider] : null
        if (!entry) return
        providers[seat.provider] = {
          baseUrl: (entry.baseUrl || '').trim(),
          apiKey: (entry.apiKey || '').trim(),
        }
      })
      var delphi = {
        providers: providers,
        seats: seats,
        thresholdPercent: Number(draft.thresholdPercent),
        maxRounds: Number(draft.maxRounds),
      }
      // `active` is the Host's read-only snapshot and deliberately NOT written:
      // a settings file that could set it would let an edited document forge
      // the displayed seats (review SEC-01). The save replaces the whole block,
      // so the Host recomputes the snapshot on the volatile update that follows.
      // DSH's SettingsPathOpView: path-addressed, one op per field. The whole
      // block is one op so the sections can never be saved half-way.
      return [{ op: 'set', path: ['delphi'], value: delphi }]
    }

    /** A labelled text input. */
    function Field(props) {
      return React.createElement(
        'label',
        { style: { display: 'flex', flexDirection: 'column', gap: STYLE_SPACING_TIGHT, flex: 1, minWidth: 0 } },
        React.createElement('span', { style: { fontSize: STYLE_FONT_SIZE_SMALL, color: 'var(--dsw-alias-label-tertiary)' } }, props.label),
        React.createElement('input', {
          type: 'text',
          value: props.value,
          disabled: props.disabled,
          onChange: function (event) { props.onChange(event.target.value) },
          style: {
            padding: '6px 10px',
            borderRadius: STYLE_BORDER_RADIUS,
            border: '1px solid var(--dsw-alias-border-l2)',
            background: 'var(--dsw-alias-bg-layer-2)',
            color: 'var(--dsw-alias-label-primary)',
            fontSize: STYLE_FONT_SIZE_BODY,
          },
        }),
        props.hint
          ? React.createElement('span', { style: { fontSize: STYLE_FONT_SIZE_HINT, color: 'var(--dsw-alias-label-tertiary)' } }, props.hint)
          : null,
      )
    }

    /** One provider's models as an `<optgroup>`, so the select body stays shallow. */
    function CatalogGroup(props) {
      return React.createElement(
        'optgroup',
        { label: props.group.providerName || props.group.provider },
        props.group.models.map(function (model) {
          return React.createElement(
            'option',
            { key: model, value: props.group.provider + '\u0000' + model },
            model,
          )
        }),
      )
    }

    /** Current composite picker value for one seat (provider + NUL + model). */
    function pickerValue(catalogs, provider, model) {
      if (typeof model !== 'string' || model === '') return ''
      var fallback = ''
      for (var i = 0; i < catalogs.length; i++) {
        var group = catalogs[i]
        if (group.models.indexOf(model) < 0) continue
        var encoded = group.provider + '\u0000' + model
        if (group.provider === provider) return encoded
        if (!fallback) fallback = encoded
      }
      return fallback
    }

    /** Split a composite picker value back into provider and model. */
    function parsePick(raw) {
      if (typeof raw !== 'string') return null
      var sep = raw.indexOf('\u0000')
      if (sep <= 0) return null
      return { provider: raw.slice(0, sep), model: raw.slice(sep + 1) }
    }

    /**
     * The catalog picker beside the model text input.
     *
     * Blank means "keep whatever was typed": an empty option is only the initial
     * state, and selecting it must not clear a model the operator pinned by hand.
     */
    function CatalogPicker(props) {
      if (props.catalogs.length === 0) return null
      return React.createElement(
        'label',
        { style: { display: 'flex', flexDirection: 'column', gap: STYLE_SPACING_TIGHT } },
        React.createElement(
          'span',
          { style: { fontSize: STYLE_FONT_SIZE_SMALL, color: 'var(--dsw-alias-label-tertiary)' } },
          props.t('pickModel'),
        ),
        React.createElement(
          'select',
          {
            value: pickerValue(props.catalogs, props.provider, props.value),
            disabled: props.disabled,
            onChange: function (event) {
              var pick = parsePick(event.target.value)
              if (!pick) return
              var group = null
              for (var i = 0; i < props.catalogs.length; i++) {
                if (props.catalogs[i].provider === pick.provider) { group = props.catalogs[i]; break }
              }
              props.onPick(
                pick.provider,
                pick.model,
                group ? { baseUrl: group.baseUrl, apiKey: group.apiKey } : null,
              )
            },
            style: {
              padding: '6px 10px',
              borderRadius: STYLE_BORDER_RADIUS,
              border: '1px solid var(--dsw-alias-border-l2)',
              background: 'var(--dsw-alias-bg-layer-2)',
              color: 'var(--dsw-alias-label-primary)',
              fontSize: STYLE_FONT_SIZE_BODY,
              maxWidth: STYLE_SELECT_MAX_WIDTH,
            },
          },
          React.createElement('option', { value: '' }, '—'),
          props.catalogs.map(function (group) {
            return React.createElement(CatalogGroup, { key: group.provider, group: group })
          }),
        ),
      )
    }

    /** Render one seat row: role, model text input, and a catalog select when available. */
    function SeatRow(props) {
      var seat = props.seat
      return React.createElement(
        'div',
        { style: { display: 'flex', gap: STYLE_SPACING, alignItems: 'flex-end', padding: '4px 0' } },
        React.createElement(Field, {
          label: props.t('role'),
          value: seat.role,
          disabled: props.disabled,
          onChange: function (v) { props.onChange('role', v) },
        }),
        React.createElement(Field, {
          label: props.t('model'),
          value: seat.model,
          disabled: props.disabled,
          onChange: function (v) { props.onChange('model', v) },
        }),
        React.createElement(Field, {
          label: props.t('provider'),
          value: seat.provider || '',
          disabled: props.disabled,
          onChange: function (v) { props.onChange('provider', v) },
        }),
        React.createElement(CatalogPicker, {
          t: props.t,
          provider: seat.provider || '',
          value: seat.model,
          disabled: props.disabled,
          catalogs: props.catalogs,
          onPick: props.onPick,
        }),
      )
    }

    /**
     * The page's section list, in render order.
     *
     * Split out of the component so the component stays a state machine — the
     * markup is a pure function of the draft and the flags, which is also what
     * makes it readable without scrolling through a hook order.
     */
    function pageSections(f) {
      var t = f.t
      var children = []

      if (!f.writable) children.push(React.createElement('p', { key: 'ro', role: 'status' }, t('readOnly')))
      children.push(
        React.createElement(
          'p',
          { key: 'sum', style: { fontSize: STYLE_FONT_SIZE_SMALL, color: 'var(--dsw-alias-label-tertiary)' } },
          t('summary'),
        ),
      )
      if (f.noSeats) {
        children.push(React.createElement('p', { key: 'fb', style: { fontSize: STYLE_FONT_SIZE_SMALL } }, t('fallbackNote')))
      }

      children.push(React.createElement(activeModelsSection, { key: 'active', f: f }))
      children.push(React.createElement(seatsSection, { key: 'seats', f: f }))
      children.push(React.createElement(providersSection, { key: 'providers', f: f }))
      children.push(React.createElement(consensusSection, { key: 'consensus', f: f }))

      if (f.problem) {
        var message = f.problem === 'gateway'
          ? t('invalidGateway')
          : f.problem === 'provider' ? t('invalidProvider') : t('invalid')
        children.push(errorLine('inv', message))
      }
      if (f.failed) children.push(errorLine('fail', t('saveFailed')))

      children.push(React.createElement(saveAction, { key: 'actions', f: f }))
      return children
    }

    /**
     * The read-only "currently active Delphi models" section.
     *
     * Shown above the editors so the answer to "which three models will a review
     * use right now" is the first thing on the page. Nothing here is an input:
     * the operator edits seats in the section below, and this only reflects the
     * winning source back.
     */
    function activeModelsSection(props) {
      var f = props.f
      var t = f.t
      var active = f.active
      var children = [
        React.createElement('h4', { key: 'h', style: { margin: '0 0 4px', fontSize: STYLE_FONT_SIZE_BODY } }, t('activeModels')),
        React.createElement(
          'p',
          { key: 'hint', style: { fontSize: STYLE_FONT_SIZE_SMALL, color: 'var(--dsw-alias-label-tertiary)', margin: 0 } },
          t('activeModelsHint'),
        ),
        React.createElement(
          'p',
          { key: 'src', style: { fontSize: STYLE_FONT_SIZE_SMALL, margin: '4px 0' } },
          active ? t(active.source === 'settings' ? 'sourceSettings' : 'sourceFile') : t('sourceNone'),
        ),
      ]
      if (active) {
        children.push(
          React.createElement(
            'ul',
            { key: 'seats', style: { margin: '2px 0', paddingLeft: 18, fontSize: STYLE_FONT_SIZE_SMALL } },
            active.seats.map(function (seat, index) {
              return React.createElement(
                'li',
                { key: index },
                seat.role + ': ' + (seat.model || t('seatNone')) + ' (' + t('routingUnverified') + ')',
              )
            }),
          ),
        )
      }
      return React.createElement('section', { style: { marginTop: STYLE_SPACING_WIDE } }, children)
    }

    /** One red line of form feedback. */
    function errorLine(key, message) {
      var style = { fontSize: STYLE_FONT_SIZE_SMALL, color: 'var(--dsw-alias-state-error-primary)' }
      return React.createElement('p', { key: key, role: 'alert', style: style }, message)
    }

    /** The three seat editors plus the catalog failure note. */
    function seatsSection(props) {
      var f = props.f
      var t = f.t
      return React.createElement(
        'section',
        null,
        React.createElement('h4', { style: { margin: '12px 0 4px', fontSize: STYLE_FONT_SIZE_BODY } }, t('seats')),
        React.createElement(
          'p',
          { style: { fontSize: STYLE_FONT_SIZE_SMALL, color: 'var(--dsw-alias-label-tertiary)', margin: 0 } },
          t('seatsHint'),
        ),
        f.draft.seats.map(function (seat, index) {
          return React.createElement(SeatRow, {
            key: index,
            t: t,
            seat: seat,
            catalogs: f.catalogs,
            disabled: f.disabled,
            onChange: function (key, value) { f.editSeat(index, key, value) },
            onPick: function (provider, model, connection) {
              f.pickSeat(index, provider, model, connection)
            },
          })
        }),
        f.catalogs.length === 0 && f.catalogError
          ? React.createElement('p', { style: { fontSize: STYLE_FONT_SIZE_SMALL } }, t('catalogFailed'))
          : null,
      )
    }

    /** Names of providers referenced by at least one seat, in seat order. */
    function providerNames(draft) {
      var names = []
      var seats = draft.seats || []
      for (var i = 0; i < seats.length; i++) {
        var name = seats[i] && typeof seats[i].provider === 'string' ? seats[i].provider.trim() : ''
        if (name && names.indexOf(name) < 0) names.push(name)
      }
      return names
    }

    /** One provider block for every provider the seats use. */
    function providersSection(props) {
      var f = props.f
      var t = f.t
      var names = providerNames(f.draft)
      if (names.length === 0) return null
      var blocks = names.map(function (name) {
        var provider = (f.draft.providers && f.draft.providers[name]) || { baseUrl: '', apiKey: '' }
        return React.createElement(
          'div',
          { key: name, style: { marginTop: STYLE_SPACING_WIDE } },
          React.createElement(
            'h5',
            { style: { margin: '0 0 4px', fontSize: STYLE_FONT_SIZE_SMALL } },
            t('providerLabel', { name: name }),
          ),
          React.createElement(
            'div',
            { style: { display: 'flex', gap: STYLE_SPACING } },
            React.createElement(Field, {
              label: t('gateway'),
              value: provider.baseUrl || '',
              hint: t('gatewayHint'),
              disabled: f.disabled,
              onChange: function (v) { f.editProvider(name, 'baseUrl', v) },
            }),
            React.createElement(Field, {
              label: t('apiKey'),
              value: provider.apiKey || '',
              hint: t('apiKeyHint'),
              disabled: f.disabled,
              onChange: function (v) { f.editProvider(name, 'apiKey', v) },
            }),
          ),
        )
      })
      return React.createElement(
        'section',
        null,
        React.createElement('h4', { style: { margin: '12px 0 4px', fontSize: STYLE_FONT_SIZE_BODY } }, t('providers')),
        React.createElement(
          'p',
          { style: { fontSize: STYLE_FONT_SIZE_SMALL, color: 'var(--dsw-alias-label-tertiary)', margin: 0 } },
          t('providersHint'),
        ),
        blocks,
      )
    }

    /** Consensus threshold and the round cap. */
    function consensusSection(props) {
      var f = props.f
      var t = f.t
      return React.createElement(
        'section',
        { style: { display: 'flex', gap: STYLE_SPACING, marginTop: STYLE_SPACING_WIDE } },
        React.createElement(Field, {
          label: t('threshold'),
          value: String(f.draft.thresholdPercent),
          disabled: f.disabled,
          onChange: function (v) { f.editField('thresholdPercent', v) },
        }),
        React.createElement(Field, {
          label: t('maxRounds'),
          value: String(f.draft.maxRounds),
          disabled: f.disabled,
          onChange: function (v) { f.editField('maxRounds', v) },
        }),
      )
    }

    /**
     * Save-button styling from the Host theme.
     *
     * Uses the same primary-fill / foreground pair as DSH's own primary button
     * (`Button.module.css`); `brand-primary-invert` is the same dark value as
     * `brand-primary` in the light theme, which made the label invisible.
     */
    function saveButtonStyle(writing) {
      return {
        padding: '6px 14px',
        borderRadius: STYLE_BORDER_RADIUS,
        border: '1px solid transparent',
        cursor: writing ? 'not-allowed' : 'pointer',
        background: 'var(--dsw-alias-button-primary-fill)',
        color: 'var(--dsw-alias-label-primary-foreground)',
        fontSize: STYLE_FONT_SIZE_BODY,
        opacity: writing ? SAVING_OPACITY : 1,
      }
    }

    /** The single save button; disabled while a write is not possible. */
    function saveAction(props) {
      var f = props.f
      var t = f.t
      var blockedStyle = saveButtonStyle(f.writing)
      return React.createElement(
        'div',
        { style: { marginTop: STYLE_SPACING_WIDE } },
        React.createElement(
          'button',
          { type: 'button', disabled: f.writing, onClick: f.save, style: blockedStyle },
          f.saving ? t('saving') : t('save'),
        ),
      )
    }

    /**
     * The three "nothing to show yet" states, decided once.
     *
     * `refused` carries the element to render; the caller returns it verbatim.
     */
    function pageGate(t, scope, snapshot, draft) {
      if (!scope) return { refused: React.createElement('p', null, t('unavailable')) }
      if (snapshot && snapshot.status === 'unavailable') {
        return { refused: React.createElement('p', { role: 'status' }, t('unavailable')) }
      }
      if (!draft) return { refused: React.createElement('p', { role: 'status' }, t('catalogLoading')) }
      return { refused: null }
    }

    /** Subscribe to the Host's accepted values and seed the draft from them. */
    function useDraftSubscription(scope, setSnapshot, setDraft) {
      React.useEffect(
        function () {
          if (!scope) return function () {}
          var cancelled = false
          function sync() {
            var next = scope.getSnapshot()
            if (cancelled) return
            setSnapshot(next)
            setDraft(function (current) {
              // Never clobber what the user is typing: seed once, and re-seed only
              // after a save lands (current === null).
              if (current !== null) return current
              return draftFrom(next && next.value)
            })
          }
          sync()
          var unsubscribe = scope.subscribe ? scope.subscribe(sync) : null
          return function () {
            cancelled = true
            if (typeof unsubscribe === 'function') unsubscribe()
          }
        },
        [scope],
      )
    }

    /** Offer the Host's configured models, grouped by provider, when reachable. */
    function useCatalogSubscription(ctx, setCatalogs, setCatalogError) {
      React.useEffect(
        function () {
          var cancelled = false
          var request = catalogRequest(ctx)
          if (!request) return function () {}
          var directory = providerDirectoryRequest(ctx)
          Promise.all([
            request,
            directory ? directory.catch(function () { return null }) : Promise.resolve(null),
            settingsNamespaces(ctx),
          ])
            .then(function (results) {
              if (cancelled) return
              var groups = healthyCatalogGroups(results[0])
              if (!groups) { setCatalogError('failed'); return }
              var directoryResponse = results[1]
              var entries = directoryResponse && directoryResponse.ok && Array.isArray(directoryResponse.value)
                ? directoryResponse.value : []
              setCatalogs(enrichCatalogs(groups, entries, results[2] || []))
            })
            .catch(function () {
              if (!cancelled) setCatalogError('failed')
            })
          return function () {
            cancelled = true
          }
        },
        [ctx],
      )
    }

    /** One seat updated in place: the edited key replaced, the other kept. */
    function withSeatEdit(seats, index, key, value) {
      var next = seats.slice()
      var edited = Object.assign({}, next[index])
      edited[key] = value
      next[index] = edited
      return next
    }

    /**
     * Apply one catalog pick: the seat takes provider + model, and the provider
     * block is created (or its blank fields filled) from the DSH provider's
     * gateway/credential reference. Existing operator edits are kept.
     */
    function seatPickPatch(draft, index, provider, model, connection) {
      var seats = draft.seats.slice()
      seats[index] = Object.assign({}, seats[index], { model: model, provider: provider })
      var providers = Object.assign({}, draft.providers)
      if (provider) {
        var existing = providers[provider] || { baseUrl: '', apiKey: '' }
        providers[provider] = {
          baseUrl: String(existing.baseUrl || '').trim() !== ''
            ? existing.baseUrl
            : ((connection && connection.baseUrl) || ''),
          apiKey: String(existing.apiKey || '').trim() !== ''
            ? existing.apiKey
            : ((connection && connection.apiKey) || ''),
        }
      }
      return { seats: seats, providers: providers }
    }

    /** Hand the action handlers live getters, so a save always reads current state. */
    function pageActionParams(state, scope, facts) {
      return {
        setDraft: state.setDraft,
        setFailed: state.setFailed,
        setSaving: state.setSaving,
        getScope: function () { return scope },
        getDraft: function () { return state.draft },
        getSnapshot: function () { return state.snapshot },
        getSaving: function () { return state.saving },
        getDisabled: function () { return facts.disabled },
        getNoSeats: function () { return facts.noSeats },
        getProblem: function () { return facts.problem },
      }
    }

    /** The props the section list renders from. */
    function pageSectionProps(t, state, facts, actions) {
      return {
        t: t,
        draft: state.draft,
        catalogs: state.catalogs,
        catalogError: state.catalogError,
        disabled: facts.disabled,
        writing: facts.disabled || Boolean(facts.problem),
        noSeats: facts.noSeats,
        writable: facts.writable,
        active: facts.active,
        problem: facts.problem,
        failed: state.failed,
        saving: state.saving,
        editSeat: actions.editSeat,
        editField: actions.editField,
        editProvider: actions.editProvider,
        pickSeat: actions.pickSeat,
        save: actions.save,
      }
    }

    /**
     * Why a save cannot proceed, or null when it can.
     *
     * Two distinct refusals: `busy` (already saving, or the form is read-only)
     * is silent, anything else is the operator's error and gets a banner.
     */
    function saveRefused(params) {
      if (!params.getScope() || params.getSaving() || params.getDisabled()) return 'busy'
      // A form with no seats has nothing to save: clearing seats is what makes
      // the JSON file apply again, and that is an explicit act, not a blank save.
      if (params.getNoSeats() || params.getProblem()) return 'invalid'
      return null
    }

    /** POST the draft and reconcile the form with what the Host accepted. */
    function commitDraft(params) {
      var snapshot = params.getSnapshot()
      params.setSaving(true)
      params.setFailed(false)
      Promise.resolve(params.getScope().mutate(saveOperations(params.getDraft()), snapshot ? snapshot.revision : undefined))
        .then(function (accepted) {
          if (!accepted) params.setFailed(true)
          else params.setDraft(null)
        })
        .catch(function (error) {
          console.error('[xp-gate] delphi save failed', error)
          params.setFailed(true)
        })
        .then(function () {
          params.setSaving(false)
        })
    }

    /**
     * The page's mutation handlers and the save sequence.
     *
     * Busy and invalid are separate refusals: one is "do nothing", the other is
     * "tell the user why". Folding them into one predicate is what made the
     * handler a nest of early returns.
     */
    function pageActions(params) {
      /** Apply a draft change and drop any stale "save failed" banner with it. */
      function amend(change) {
        params.setFailed(false)
        params.setDraft(function (current) {
          return Object.assign({}, current, change(current))
        })
      }

      function editSeat(index, key, value) {
        amend(function (current) {
          return { seats: withSeatEdit(current.seats, index, key, value) }
        })
      }

      function editField(key, value) {
        amend(function () {
          return { [key]: value }
        })
      }

      function editProvider(name, key, value) {
        amend(function (current) {
          var providers = Object.assign({}, current.providers)
          var entry = Object.assign({}, providers[name] || { baseUrl: '', apiKey: '' })
          entry[key] = value
          providers[name] = entry
          return { providers: providers }
        })
      }

      function pickSeat(index, provider, model, connection) {
        amend(function (current) {
          return seatPickPatch(current, index, provider, model, connection)
        })
      }

      function save() {
        var refusal = saveRefused(params)
        if (refusal === null) commitDraft(params)
        else if (refusal === 'invalid') params.setFailed(true)
      }

      return { editSeat: editSeat, editField: editField, editProvider: editProvider, pickSeat: pickSeat, save: save }
    }

    /** The six pieces of state the page keeps, unwrapped for readability. */
    function usePageState() {
      var snapshotState = React.useState(null)
      var draftState = React.useState(null)
      var catalogsState = React.useState([])
      var catalogErrorState = React.useState('')
      var savingState = React.useState(false)
      var failedState = React.useState(false)
      return {
        snapshot: snapshotState[0],
        snapshotValue: snapshotState[0] ? snapshotState[0].value : undefined,
        draft: draftState[0],
        setDraft: draftState[1],
        setSnapshot: snapshotState[1],
        catalogs: catalogsState[0],
        setCatalogs: catalogsState[1],
        catalogError: catalogErrorState[0],
        setCatalogError: catalogErrorState[1],
        saving: savingState[0],
        setSaving: savingState[1],
        failed: failedState[0],
        setFailed: failedState[1],
      }
    }

    /** The page's derived flags: is the form writable, and what is wrong with it. */
    function pageFacts(state) {
      var draft = state.draft
      var writable = state.snapshot ? state.snapshot.writable !== false : false
      return {
        writable: writable,
        problem: validationError(draft.seats, draft.providers),
        disabled: !writable || state.saving,
        noSeats: !draft.seats.some(function (seat) { return (seat.model || '').trim() }),
        active: activeModelsOf(state.snapshotValue),
      }
    }

    /** The configuration page: seat editors, gateway, and one save. */
    function DelphiConfigPage(props) {
      var t = props.t
      var scope = props.scope
      var state = usePageState()

      useDraftSubscription(scope, state.setSnapshot, state.setDraft)
      useCatalogSubscription(props.ctx, state.setCatalogs, state.setCatalogError)

      var gate = pageGate(t, scope, state.snapshot, state.draft)
      if (gate.refused) return gate.refused

      var facts = pageFacts(state)
      var actions = pageActions(pageActionParams(state, scope, facts))
      var children = pageSections(pageSectionProps(t, state, facts, actions))
      return React.createElement('div', { style: { padding: '4px 0 8px' } }, children)
    }

    /**
     * What the page renders for a slot dispatch.
     *
     * `summary` is the row's one-liner when the package declares no description;
     * `page` is the configuration form.
     */
    /**
     * The Host's live settings scope for this plugin, or null.
     *
     * A Host without the forms service is not a failure: the page then renders
     * its "read-only / unavailable" branch instead of throwing at mount.
     */
    function configScope(ctx) {
      if (!ctx || !ctx.configForms || typeof ctx.configForms.get !== 'function') return null
      try {
        return ctx.configForms.get(NS)
      } catch (error) {
        console.warn('[xp-gate] configForms.get failed', error && error.message)
        return null
      }
    }

    function DelphiConfigEntry(props) {
      var ctx = props.ctx
      var t = props.t || translator(ctx)
      if (props.view === 'summary') return t('summary')
      return React.createElement(DelphiConfigPage, { ctx: ctx, t: t, scope: configScope(ctx) })
    }

    /**
     * Static "Delphi review" section of the DSH session panel (top-right).
     *
     * Reads the same settings form the Plugins page edits: the Host fills the
     * read-only `delphi.active` snapshot (settings seats when saved, otherwise
     * `.delphi-config.json`), so this shows the seats a review will use without
     * adding another edit surface.
     */
    function DelphiPanelSection(props) {
      var ctx = props.ctx
      var t = props.t || translator(ctx)
      var scope = configScope(ctx)
      var initial = scope && typeof scope.getSnapshot === 'function' ? scope.getSnapshot() : null
      var snapshotState = React.useState(initial)
      React.useEffect(function () {
        if (!scope) return function () {}
        function sync() { snapshotState[1](scope.getSnapshot()) }
        sync()
        return typeof scope.subscribe === 'function' ? scope.subscribe(sync) : function () {}
      }, [scope])
      var active = activeModelsOf(snapshotState[0] && snapshotState[0].value)
      if (!active) return null
      var rows = active.seats.map(function (seat, index) {
        var provider = seat.provider ? ' (' + seat.provider + ')' : ''
        return React.createElement(
          'div',
          { key: index, 'data-session-panel-row': '' },
          React.createElement(
            'span',
            { 'data-row-part': 'body' },
            React.createElement(
              'span',
              { 'data-row-part': 'content' },
              seat.role + ': ' + (seat.model || t('seatNone')) + provider,
            ),
          ),
        )
      })
      return React.createElement('div', null, rows)
    }

    module.exports.inject = ['slots', 'locale', 'configForms', 'remote', 'remote.models', 'remote.llm']
    module.exports.NS = NS
    module.exports.PKG = PKG
    module.exports.ROW_ID = ROW_ID
    module.exports.saveOperations = saveOperations
    module.exports.seatsOf = seatsOf
    module.exports.catalogSession = catalogSession
    module.exports.catalogRequest = catalogRequest
    module.exports.providerConnection = providerConnection
    module.exports.seatPickPatch = seatPickPatch
    module.exports.saveButtonStyle = saveButtonStyle
    module.exports.activeModelsOf = activeModelsOf
    module.exports.validationError = validationError
    module.exports.DEFAULTS = {
      thresholdPercent: DEFAULT_THRESHOLD_PERCENT,
      maxRounds: DEFAULT_MAX_ROUNDS,
    }

    /**
     * Mount the page.
     *
     * The row page lives on `plugins.row.config`; the read-only model summary
     * also joins the Chat session panel through `conversation.session.panel.section`.
     * Both follow the Loader row's lifetime.
     */
    module.exports.apply = function apply(ctx) {
      if (typeof ctx.effect === 'function') {
        ctx.effect(function () {
          return ctx.locale.register(LOCALE_NS, { en: en, zh: zh })
        }, 'xp-gate: dictionaries')
      }
      if (!ctx.slots || typeof ctx.slots.inject !== 'function') return
      ctx.slots.inject('plugins.row.config', function () {
        return ctx.slots.register(
          {
            name: 'plugins.row.config',
            key: PKG + '#' + ROW_ID,
            locale: LOCALE_NS,
            // DSH slots pass only owner props plus this inject face; they never
            // add the plugin's ctx. Without it the page cannot reach configForms
            // and renders "plugin not loaded".
            inject: function () { return { ctx: ctx } },
          },
          DelphiConfigEntry,
        )
      })
      ctx.slots.inject('conversation.session.panel.section', function () {
        return ctx.slots.register(
          {
            name: 'conversation.session.panel.section',
            id: 'xp-gate-delphi',
            order: 50,
            label: 'Delphi review',
            locale: LOCALE_NS,
            inject: function () { return { ctx: ctx } },
          },
          DelphiPanelSection,
        )
      })
    }

    return module.exports
  },
})
