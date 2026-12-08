package com.splinch.nethra.feature.projects

import androidx.test.platform.app.InstrumentationRegistry
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.StateRestorationTester
import androidx.compose.ui.test.junit4.createComposeRule
import org.junit.Rule
import androidx.room.Room
import com.splinch.nethra.app.MainActivity
import com.splinch.nethra.data.database.NethraDatabase
import com.splinch.nethra.feature.feed.model.*
import com.splinch.nethra.feature.scheduler.NotificationHelper
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class TaskNotificationTest {
    @get:Rule val compose = createComposeRule()
    private val context = InstrumentationRegistry.getInstrumentation().targetContext

    @Test fun ownerActionsHaveDistinctIntentTargetsAndSurviveLocalRestart() {
        val id = java.util.UUID.randomUUID().toString()
        val snooze = NotificationHelper.taskChoiceIntent(context, id, "event", "host", "SNOOZE")
        val dismiss = NotificationHelper.taskChoiceIntent(context, id, "event", "host", "DISMISS")
        assertNotEquals(snooze.data, dismiss.data)
        assertEquals(com.splinch.nethra.feature.notification.NotificationTapReceiver::class.java.name, snooze.component?.className)
        assertFalse(snooze.getBooleanExtra(MainActivity.EXTRA_OPEN_VOICE, false))
        val prefix = "action-test-${java.util.UUID.randomUUID()}-"
        val isolated = object : android.content.ContextWrapper(context) {
            override fun getApplicationContext(): android.content.Context = this
            override fun getSharedPreferences(name: String, mode: Int): android.content.SharedPreferences = context.getSharedPreferences(prefix + name, mode)
        }
        try {
            val first = com.splinch.nethra.data.sync.lan.DeviceCommandSync(isolated)
            assertTrue(first.queueNotificationAction(id, "event", "host", "SNOOZE"))
            val reopened = com.splinch.nethra.data.sync.lan.DeviceCommandSync(isolated)
            assertFalse(reopened.queueNotificationAction(id, "event", "host", "DISMISS"))
            assertEquals("SNOOZE", reopened.pendingNotificationActions().single().getString("action"))
        } finally {
            isolated.getSharedPreferences("junction_device_commands", android.content.Context.MODE_PRIVATE).edit().clear().commit()
        }
    }

    @Test fun taskTargetsAreDistinctAndNeverRequestMicrophone() {
        val first = NotificationHelper.taskIntent(context, "task-1")
        val second = NotificationHelper.taskIntent(context, "task-2")
        assertNotEquals(first.data, second.data)
        assertEquals("task-1", first.getStringExtra(MainActivity.EXTRA_TASK_ID))
        assertFalse(first.getBooleanExtra(MainActivity.EXTRA_OPEN_VOICE, false))
        assertEquals(MainActivity::class.java.name, first.component?.className)
        val review = NotificationHelper.taskIntent(context, "task-1", "approval-1")
        assertNotEquals(first.data, review.data)
        assertNotEquals(review.data, NotificationHelper.taskIntent(context, "task-1", "approval-2").data)
        assertEquals("approval-1", review.getStringExtra(MainActivity.EXTRA_APPROVAL_ID))
        assertFalse(review.getBooleanExtra(MainActivity.EXTRA_OPEN_VOICE, false))
        val reply = NotificationHelper.taskIntent(context, "task-1", reply = true)
        assertNotEquals(first.data, reply.data)
        assertNotEquals(review.data, reply.data)
        assertTrue(reply.getBooleanExtra(MainActivity.EXTRA_REPLY_TO_TASK, false))
        assertFalse(reply.getBooleanExtra(MainActivity.EXTRA_OPEN_VOICE, false))
        val invitation = NotificationHelper.taskIntent(context, "task-1", reply = true, invitationQuestionId = "question-1", invitationCommandId = "delivery-1")
        assertNotEquals(reply.data, invitation.data)
        assertEquals("question-1", invitation.getStringExtra(MainActivity.EXTRA_INVITATION_QUESTION_ID))
        assertEquals("delivery-1", invitation.getStringExtra(MainActivity.EXTRA_INVITATION_COMMAND_ID))
        assertFalse(invitation.getBooleanExtra(MainActivity.EXTRA_OPEN_VOICE, false))
    }

    @Test fun approvalRedeliveryAfterHistoryCommitKeepsOneReviewTarget() = runBlocking {
        val dbName = "alert-restart-${java.util.UUID.randomUUID()}.db"
        fun openDb() = Room.databaseBuilder(context, NethraDatabase::class.java, dbName).build()
        class InterruptedBeforeAlert : RuntimeException()
        val offline = object : android.content.ContextWrapper(context) {
            override fun getSystemService(name: String): Any? {
                if (name == android.content.Context.NOTIFICATION_SERVICE) throw InterruptedBeforeAlert()
                return super.getSystemService(name)
            }
        }
        val args = org.json.JSONObject().put("eventId", "event-1").put("taskId", "task-1")
            .put("approvalId", "approval-1").put("title", "Review needed").put("body", "Review the draft")
        var db = openDb()
        try {
            try {
                NotificationHelper.showTaskOutcome(offline, args, dao = db.feedDao())
                fail("Expected interruption after the feed commit")
            } catch (_: InterruptedBeforeAlert) { }
            db.close()
            db = openDb()
            val result = NotificationHelper.showTaskOutcome(offline, args, dao = db.feedDao())
            assertTrue(result.getBoolean("historySaved"))
            assertTrue(result.getBoolean("duplicate"))
            val row = db.feedDao().getAll().single()
            assertEquals("event-1", row.id)
            assertEquals(FeedStatus.NEW, row.status)
            assertEquals("nethra-task:task-1", row.threadKey)
            assertEquals("review_approval:approval-1", row.actionHint)
            assertEquals("PAIRED_HOST", row.provenance)
            val intent = requireNotNull(NotificationHelper.feedTaskIntent(context, row.source, row.threadKey, row.actionHint))
            val task = mapOf("id" to "task-1", "goal" to "Draft", "status" to "WAITING_FOR_USER")
            var pending = "approval-1"
            val reads = mutableListOf<String?>()
            val writes = mutableListOf<String>()
            val screen = StateRestorationTester(compose)
            screen.setContent {
                NethraPanel(initialTaskId = intent.getStringExtra(MainActivity.EXTRA_TASK_ID),
                    initialApprovalId = intent.getStringExtra(MainActivity.EXTRA_APPROVAL_ID),
                    requestTask = { type, payload ->
                        when (type) {
                            "nethra.list" -> mapOf("objectives" to listOf(task))
                            "nethra.get" -> {
                                check(payload["id"] == task["id"])
                                val target = payload["approvalId"] as String?
                                reads.add(target)
                                val available = target == null || target == pending
                                val approval = mapOf("id" to pending, "tool" to pending, "status" to "PENDING")
                                mapOf("task" to task, "approvalUnavailable" to !available,
                                    "approvals" to if (available) listOf(approval) else emptyList())
                            }
                            "nethra.status", "nethra.reunion" -> emptyMap()
                            else -> { writes.add(type); emptyMap() }
                        }
                    })
            }
            fun awaitText(text: String) = compose.waitUntil(10_000) {
                compose.onAllNodesWithText(text, substring = true).fetchSemanticsNodes().isNotEmpty()
            }
            awaitText("Approval · approval-1")
            compose.runOnIdle { pending = "approval-2" }
            screen.emulateSavedInstanceStateRestore()
            awaitText("This approval is no longer pending")
            compose.onNodeWithText("Approve exact action").assertDoesNotExist()
            compose.onNodeWithText("Reject").assertDoesNotExist()
            compose.onNodeWithText("All tasks").performClick()
            awaitText("View details")
            screen.emulateSavedInstanceStateRestore()
            awaitText("View details")
            compose.runOnIdle { assertTrue(reads.isNotEmpty() && reads.all { it == "approval-1" }) }
            compose.onNodeWithText("View details").performScrollTo().performClick()
            awaitText("Approval · approval-2")
            compose.onNodeWithText("Approve exact action").assertIsEnabled()
            compose.onNodeWithText("Reject").assertIsEnabled()
            compose.runOnIdle {
                assertNull(reads.last())
                assertTrue(writes.isEmpty())
            }
        } finally {
            db.close()
            context.deleteDatabase(dbName)
        }
    }

    @Test fun duplicateDeliveryKeepsDismissedHistory() = runBlocking {
        val db = Room.inMemoryDatabaseBuilder(context, NethraDatabase::class.java).build()
        try {
            val dao = db.feedDao()
            val item = FeedItemEntity(id = "notification-event", source = "Nethra", packageName = context.packageName,
                category = FeedCategory.PROJECTS, title = "Funding", body = "Needs input", timestamp = 1,
                priority = 8, status = FeedStatus.NEW, threadKey = "nethra-task:task-1", actionHint = "open_task")
            assertTrue(dao.insertNotificationOnce(item) != -1L)
            dao.archive(item.id, 2)
            dao.markNotificationSeen(item.id, 3)
            assertEquals(-1L, dao.insertNotificationOnce(item))
            assertEquals(FeedStatus.ARCHIVED, dao.getById(item.id)?.status)
            assertEquals(1, dao.countAll())
        } finally { db.close() }
    }
}
