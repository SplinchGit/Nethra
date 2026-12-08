package com.splinch.nethra.feature.projects

internal fun reviewApprovals(target: String?, rows: List<Map<*, *>>, unavailable: Boolean): List<Map<*, *>> =
    when {
        unavailable -> emptyList()
        target == null -> rows
        else -> rows.filter { it["id"] == target && it["status"] == "PENDING" }
    }
