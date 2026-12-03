package com.meldiq.android.ui.screens.support

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.HeadsetMic
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.repeatOnLifecycle
import com.meldiq.android.R
import com.meldiq.android.data.api.ApiClient
import com.meldiq.android.data.api.ApiException
import com.meldiq.android.data.api.GriipBuddySupportApi
import com.meldiq.android.data.api.SupportCase
import com.meldiq.android.data.api.SupportMarkets
import com.meldiq.android.data.api.SupportMessage
import com.meldiq.android.data.api.SupportReply
import com.meldiq.android.data.repo.SessionState
import com.meldiq.android.ui.LocalContainer
import com.meldiq.android.ui.components.GriipTopBar
import com.meldiq.android.ui.components.MenuRow
import com.meldiq.android.ui.theme.Griip
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

internal const val GRIIPBUDDY_SUPPORT_ROUTE = "griipbuddy-support"

@Composable
private fun rememberSupportClient(): GriipBuddySupportApi? {
    val container = LocalContainer.current
    val sessionState by container.session.state.collectAsStateWithLifecycle()
    val session = (sessionState as? SessionState.SignedIn)?.session ?: return null
    return remember(container, session.userId, session.serverUrl) {
        // A request can outlive navigation. Never let its token callback pick up a different account.
        fun currentProfile() = container.session.session?.takeIf { it.userId == session.userId && it.serverUrl == session.serverUrl }
        val api = ApiClient(
            baseUrl = { session.serverUrl },
            token = {
                currentProfile()?.token ?: container.identity.account()?.takeIf {
                    it.serverUrl.trimEnd('/') == session.serverUrl.trimEnd('/') &&
                        it.account?.identity?.userId == session.userId && currentProfile() != null
                }?.tokens?.accessToken
            },
            reauth = { currentProfile() != null && container.session.reauth() },
        )
        GriipBuddySupportApi(api, session.userId) { currentProfile()?.userId }
    }
}

@Composable
internal fun GriipBuddySupportShortcut(onOpen: () -> Unit) {
    val features = LocalContainer.current.features
    val client = rememberSupportClient() ?: return
    var granted by remember(client) { mutableStateOf(false) }
    LaunchedEffect(client) {
        if (features.has(GRIIPBUDDY_SUPPORT_ROUTE) == true) {
            granted = supportRequest { client.markets().markets.isNotEmpty() }.getOrDefault(false)
        }
    }
    if (granted) {
        MenuRow(Icons.Outlined.HeadsetMic, stringResource(R.string.griip_support_name), onClick = onOpen,
            modifier = Modifier.padding(horizontal = 12.dp))
    }
}

@Composable
internal fun GriipBuddySupportScreen(onBack: () -> Unit) {
    val client = rememberSupportClient() ?: return
    key(client) { SupportInbox(client, onBack) }
}

@Composable
private fun SupportInbox(client: GriipBuddySupportApi, onBack: () -> Unit) {
    var grant by remember { mutableStateOf<SupportMarkets?>(null) }
    var failed by remember { mutableStateOf(false) }
    var noAccess by remember { mutableStateOf(false) }
    var market by remember { mutableStateOf<String?>(null) }
    var selectedCase by remember { mutableStateOf<SupportCase?>(null) }
    var refresh by remember { mutableIntStateOf(0) }
    val drafts = remember { mutableMapOf<Pair<String, String>, SupportDraft>() }

    LaunchedEffect(refresh) {
        failed = false
        supportRequest { client.markets() }.onSuccess {
            grant = it
            market = market?.takeIf(it.markets::contains) ?: it.markets.firstOrNull()
            noAccess = it.markets.isEmpty()
            drafts.keys.retainAll { (draftMarket) -> draftMarket in it.markets }
        }.onFailure {
            if (it.accessDenied()) {
                drafts.clear()
                noAccess = true
            } else failed = true
        }
    }

    val activeMarket = market
    val currentCase = selectedCase
    if (!noAccess && activeMarket != null && currentCase != null) {
        BackHandler { selectedCase = null }
        key(activeMarket, currentCase.id) {
            val draftKey = activeMarket to currentCase.id
            val draft = remember { drafts.getOrPut(draftKey) { SupportDraft() } }
            SupportConversation(client, activeMarket, currentCase, draft, grant?.agentId, grant?.canReply(activeMarket) == true,
                onBack = { selectedCase = null }, onAccessLost = {
                    drafts.remove(draftKey)
                    selectedCase = null
                    refresh++
                })
        }
        return
    }

    Column(Modifier.fillMaxSize().background(Griip.colors.background).navigationBarsPadding()) {
        GriipTopBar(stringResource(R.string.griip_support_name), onBack = onBack)
        when {
            noAccess -> SupportNotice(stringResource(R.string.griip_support_no_access)) { refresh++ }
            failed -> SupportNotice(stringResource(R.string.griip_support_unavailable)) { refresh++ }
            activeMarket == null -> SupportLoading()
            else -> {
                val markets = grant?.markets.orEmpty()
                if (markets.size > 1) {
                    Row(Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 16.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        markets.forEach { option ->
                            FilterChip(option == activeMarket, { market = option }, { Text(marketName(option)) })
                        }
                    }
                }
                key(activeMarket) {
                    SupportCaseList(client, activeMarket, onSelect = { selectedCase = it }, onAccessLost = {
                        grant = null
                        market = null
                        refresh++
                    })
                }
            }
        }
    }
}

@Composable
private fun SupportCaseList(client: GriipBuddySupportApi, market: String, onSelect: (SupportCase) -> Unit, onAccessLost: () -> Unit) {
    var cases by remember { mutableStateOf<List<SupportCase>?>(null) }
    var failed by remember { mutableStateOf(false) }
    var refresh by remember { mutableIntStateOf(0) }
    RefreshWhileVisible(refresh, 30_000L) {
        supportRequest { client.cases(market) }.onSuccess { cases = it; failed = false }.onFailure {
            if (it.accessDenied()) {
                cases = null
                onAccessLost()
            } else failed = true
        }
    }

    when {
        failed && cases == null -> SupportNotice(stringResource(R.string.griip_support_unavailable)) { refresh++ }
        cases == null -> SupportLoading()
        else -> LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = 16.dp)) {
            item {
                Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(marketName(market), style = Griip.type.label, color = Griip.colors.textSecondary, modifier = Modifier.weight(1f))
                    TextButton(onClick = { refresh++ }) { Text(stringResource(R.string.griip_support_refresh)) }
                }
            }
            if (failed) item { SupportNotice(stringResource(R.string.griip_support_unavailable)) }
            if (cases.isNullOrEmpty()) item { SupportNotice(stringResource(R.string.griip_support_no_cases)) }
            items(cases.orEmpty(), key = { it.id }) { item ->
                Column(Modifier.fillMaxWidth().clickable { onSelect(item) }.padding(horizontal = 16.dp, vertical = 12.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(customerName(item), style = Griip.type.label, color = Griip.colors.textPrimary, modifier = Modifier.weight(1f))
                        Text(caseStatus(item), style = Griip.type.caption, color = Griip.colors.textSecondary)
                    }
                    item.preview?.takeIf(String::isNotBlank)?.let {
                        Text(it, style = Griip.type.body, color = Griip.colors.textSecondary, maxLines = 2, overflow = TextOverflow.Ellipsis)
                    }
                    if (item.unread || item.needsReply) Text(stringResource(if (item.unread) R.string.griip_support_unread else R.string.griip_support_needs_reply),
                        style = Griip.type.caption, color = Griip.colors.primary)
                }
            }
        }
    }
}

private class SupportDraft {
    var text by mutableStateOf("")
    var pending by mutableStateOf<SupportReply?>(null)
}

@Composable
private fun SupportConversation(
    client: GriipBuddySupportApi,
    market: String,
    selected: SupportCase,
    draft: SupportDraft,
    agentId: String?,
    canReply: Boolean,
    onBack: () -> Unit,
    onAccessLost: () -> Unit,
) {
    val mutex = remember { Mutex() }
    val scope = rememberCoroutineScope()
    val history = rememberLazyListState()
    var latest by remember { mutableStateOf<SupportCase?>(null) }
    var older by remember { mutableStateOf<SupportCase?>(null) }
    var lastRead by remember { mutableStateOf<String?>(null) }
    var sending by remember { mutableStateOf(false) }
    var loadingOlder by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<Int?>(if (draft.pending == null) null else R.string.griip_support_reply_retry) }
    var refresh by remember { mutableIntStateOf(0) }

    RefreshWhileVisible(refresh, 15_000L) {
        mutex.withLock {
            supportRequest { client.detail(market, selected.id) }.onSuccess { detail ->
                if (older == null && history.firstVisibleItemIndex == 0 &&
                    detail.messages.lastOrNull()?.id != latest?.messages?.lastOrNull()?.id) {
                    history.requestScrollToItem(0)
                }
                latest = detail
                if (error == R.string.griip_support_unavailable) error = null
                val lastCustomer = detail.messages.lastOrNull { it.role == "CUSTOMER" && it.visibility == "PUBLIC" }
                if (lastCustomer != null && lastCustomer.id != lastRead) {
                    supportRequest { client.markRead(market, selected.id, lastCustomer.id) }.onSuccess { lastRead = lastCustomer.id }
                }
            }.onFailure {
                if (it.accessDenied()) {
                    latest = null
                    older = null
                    onAccessLost()
                } else if (error == null) error = R.string.griip_support_unavailable
            }
        }
    }

    val detail = older ?: latest
    val assignedElsewhere = latest?.assigneeId?.let { it != agentId } == true
    Column(Modifier.fillMaxSize().background(Griip.colors.background).navigationBarsPadding().imePadding()) {
        GriipTopBar(customerName(selected), subtitle = caseStatus(latest ?: selected), onBack = onBack) {
            TextButton(onClick = { refresh++ }) { Text(stringResource(R.string.griip_support_refresh)) }
        }
        error?.let { SupportNotice(stringResource(it)) }
        if (detail == null && error == null) SupportLoading()
        LazyColumn(Modifier.weight(1f).fillMaxWidth(), state = history, reverseLayout = true,
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            if (older != null) item { TextButton(onClick = { older = null }) { Text(stringResource(R.string.griip_support_latest)) } }
            items(detail?.messages.orEmpty().asReversed().filter { it.role != "SYSTEM" }, key = { it.id }) { message ->
                SupportMessageRow(message, customerName(selected))
            }
            detail?.before?.let { before ->
                item {
                    TextButton(enabled = !loadingOlder, onClick = {
                        loadingOlder = true
                        scope.launch {
                            try {
                                mutex.withLock {
                                    supportRequest { client.detail(market, selected.id, before) }.onSuccess { older = it }.onFailure {
                                        if (it.accessDenied()) onAccessLost() else error = R.string.griip_support_unavailable
                                    }
                                }
                            } finally { loadingOlder = false }
                        }
                    }) { Text(stringResource(R.string.griip_support_older)) }
                }
            }
        }

        if (latest != null && older == null && canReply && !assignedElsewhere && latest?.status != "RESOLVED") {
            Row(Modifier.fillMaxWidth().padding(12.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(draft.text, { if (it.length <= 2000) draft.text = it }, Modifier.weight(1f), maxLines = 4,
                    label = { Text(stringResource(R.string.griip_support_reply)) }, enabled = !sending && draft.pending == null)
                Button(onClick = {
                    val reply = draft.pending ?: SupportReply.new(draft.text)
                    draft.pending = reply
                    sending = true
                    error = null
                    scope.launch {
                        try {
                            mutex.withLock {
                                supportRequest { client.reply(market, selected.id, reply) }.onSuccess {
                                    latest = it
                                    history.requestScrollToItem(0)
                                    draft.pending = null
                                    draft.text = ""
                                }.onFailure {
                                    val status = (it as? ApiException)?.status
                                    if (status != null && status in 400..499) {
                                        draft.pending = null
                                        if (it.accessDenied()) onAccessLost() else error = R.string.griip_support_reply_failed
                                    } else error = R.string.griip_support_reply_retry
                                }
                            }
                        } finally { sending = false }
                    }
                }, enabled = !sending && (draft.pending != null || draft.text.isNotBlank())) {
                    Text(stringResource(if (draft.pending == null || sending) R.string.griip_support_send else R.string.common_retry))
                }
            }
        } else if (latest?.status == "RESOLVED" && older == null) {
            SupportNotice(stringResource(R.string.griip_support_resolved))
        } else if (assignedElsewhere && older == null) {
            val assignee = latest?.assigneeName ?: stringResource(R.string.griip_support_other_staff)
            SupportNotice(stringResource(R.string.griip_support_assigned_to, assignee))
        }
    }
}

@Composable
private fun SupportMessageRow(message: SupportMessage, customer: String) {
    val sender = when {
        message.visibility == "INTERNAL" -> stringResource(R.string.griip_support_internal_note)
        message.role == "CUSTOMER" -> customer
        else -> message.staffReplyName ?: stringResource(R.string.griip_support_name)
    }
    Column(Modifier.fillMaxWidth().background(Griip.colors.primarySoft.copy(alpha = .36f)).padding(12.dp)) {
        Text(sender, style = Griip.type.label, color = Griip.colors.textPrimary)
        if (message.text.isNotBlank()) Text(message.text, style = Griip.type.body, color = Griip.colors.textPrimary,
            modifier = Modifier.padding(top = 4.dp))
        message.attachment?.let { Text(stringResource(R.string.griip_support_attachment, it.name), style = Griip.type.caption,
            color = Griip.colors.textSecondary, modifier = Modifier.padding(top = 4.dp)) }
    }
}

@Composable
private fun RefreshWhileVisible(revision: Int, interval: Long, refresh: suspend () -> Unit) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val latestRefresh by androidx.compose.runtime.rememberUpdatedState(refresh)
    LaunchedEffect(lifecycle, revision) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            while (true) {
                latestRefresh()
                delay(interval)
            }
        }
    }
}

private suspend fun <T> supportRequest(block: suspend () -> T): Result<T> = try {
    Result.success(block())
} catch (cancelled: CancellationException) {
    throw cancelled
} catch (error: Exception) {
    Result.failure(error)
}

private fun Throwable.accessDenied() = this is ApiException && status in listOf(401, 403, 404)

@Composable
private fun SupportLoading() {
    Box(Modifier.fillMaxWidth().padding(24.dp), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
}

@Composable
private fun SupportNotice(message: String, retry: (() -> Unit)? = null) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
        Text(message, style = Griip.type.body, color = Griip.colors.textSecondary)
        retry?.let { TextButton(onClick = it) { Text(stringResource(R.string.common_retry)) } }
    }
}

@Composable
private fun customerName(item: SupportCase): String = item.customer?.displayName ?: stringResource(R.string.griip_support_customer)

@Composable
private fun caseStatus(item: SupportCase): String = stringResource(when (item.status) {
    "WAITING" -> R.string.griip_support_waiting
    "RESOLVED" -> R.string.griip_support_resolved
    else -> R.string.griip_support_open
})

@Composable
private fun marketName(market: String): String = when (market) {
    "bd" -> stringResource(R.string.griip_support_bangladesh)
    "bd-dev" -> stringResource(R.string.griip_support_bangladesh_dev)
    else -> market
}
