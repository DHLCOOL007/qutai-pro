import Foundation
import SQLite3

/// Checkpoint 3 action ledger: SQLite (C API directly, no new pod
/// dependency) in WAL mode, ordinary tasks only. Private tasks never open
/// this database — the TypeScript mirror is memory-only and the module
/// refuses a private ledger outright. Same module as the web view on
/// purpose: the ledger, policy kernel and session share one lifecycle and
/// one trust boundary, and a sibling module would need its own autolinking
/// and podspec for no isolation gain.
///
/// Seven states; DISPATCHING commits write-ahead BEFORE dispatch and a
/// failed commit aborts it. Startup reconciliation moves
/// DISPATCHING/VERIFYING to UNKNOWN_OUTCOME before new work; UNKNOWN is
/// never auto-retried. Audit is append-only. Raw sensitive payloads are
/// never stored (hash + summary only). Backups never replay actions or
/// reinstate approvals: approvals are not in this database at all.
enum AgentLedgerState: String {
  case pendingApproval = "PENDING_APPROVAL"
  case dispatching = "DISPATCHING"
  case verifying = "VERIFYING"
  case confirmed = "CONFIRMED"
  case unknownOutcome = "UNKNOWN_OUTCOME"
  case failed = "FAILED"
  case cancelled = "CANCELLED"

  var allowedNext: [AgentLedgerState] {
    switch self {
    case .pendingApproval: return [.dispatching, .cancelled, .failed]
    case .dispatching: return [.verifying, .unknownOutcome, .failed]
    case .verifying: return [.confirmed, .unknownOutcome, .failed]
    case .unknownOutcome: return [.confirmed, .failed, .cancelled]
    case .confirmed, .failed, .cancelled: return []
    }
  }
}

final class AgentLedger {
  static let shared = AgentLedger()
  private var db: OpaquePointer?
  private let queue = DispatchQueue(label: "com.dhl.qutai.agent.ledger")
  private(set) var reconciledOnStartup = false

  private init() {}

  /// Open (or create) the WAL database and reconcile before new work.
  /// Returns false when the database cannot be opened — callers must fail
  /// closed rather than dispatch without a ledger.
  @discardableResult
  func openIfNeeded() -> Bool {
    queue.sync {
      if db != nil { return true }
      guard let dir = FileManager.default.urls(
        for: .applicationSupportDirectory, in: .userDomainMask
      ).first else { return false }
      try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
      let path = dir.appendingPathComponent("qutai-agent-ledger.sqlite").path
      guard sqlite3_open(path, &db) == SQLITE_OK else {
        db = nil
        return false
      }
      // WAL: crash-safe write-ahead; readers never block the writer.
      exec("PRAGMA journal_mode=WAL;")
      exec("PRAGMA synchronous=FULL;")
      exec("""
        CREATE TABLE IF NOT EXISTS actions(
          action_id TEXT PRIMARY KEY, task_id TEXT NOT NULL, tier INTEGER NOT NULL,
          state TEXT NOT NULL, summary TEXT NOT NULL, origin TEXT NOT NULL,
          recipient TEXT NOT NULL, payload_hash TEXT NOT NULL,
          confirmation TEXT, created_at REAL NOT NULL, updated_at REAL NOT NULL);
        """)
      exec("""
        CREATE TABLE IF NOT EXISTS audit(
          seq INTEGER PRIMARY KEY AUTOINCREMENT, action_id TEXT NOT NULL,
          kind TEXT NOT NULL, at REAL NOT NULL, detail TEXT NOT NULL);
        """)
      reconcileLocked()
      reconciledOnStartup = true
      return true
    }
  }

  @discardableResult
  private func exec(_ sql: String) -> Bool {
    sqlite3_exec(db, sql, nil, nil, nil) == SQLITE_OK
  }

  private func bindText(_ stmt: OpaquePointer?, _ index: Int32, _ value: String) {
    // SQLITE_TRANSIENT is -1 cast to the destructor type.
    let transient = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
    sqlite3_bind_text(stmt, index, value, -1, transient)
  }

  private func appendAuditLocked(actionId: String, kind: String, detail: String) -> Bool {
    var stmt: OpaquePointer?
    guard sqlite3_prepare_v2(
      db, "INSERT INTO audit(action_id,kind,at,detail) VALUES(?,?,?,?);", -1, &stmt, nil
    ) == SQLITE_OK else { return false }
    defer { sqlite3_finalize(stmt) }
    bindText(stmt, 1, actionId)
    bindText(stmt, 2, kind)
    sqlite3_bind_double(stmt, 3, Date().timeIntervalSince1970)
    bindText(stmt, 4, detail)
    return sqlite3_step(stmt) == SQLITE_DONE
  }

  private func stateLocked(actionId: String) -> AgentLedgerState? {
    var stmt: OpaquePointer?
    guard sqlite3_prepare_v2(
      db, "SELECT state FROM actions WHERE action_id=?;", -1, &stmt, nil
    ) == SQLITE_OK else { return nil }
    defer { sqlite3_finalize(stmt) }
    bindText(stmt, 1, actionId)
    guard sqlite3_step(stmt) == SQLITE_ROW,
          let raw = sqlite3_column_text(stmt, 0) else { return nil }
    return AgentLedgerState(rawValue: String(cString: raw))
  }

  /// Startup reconciliation: DISPATCHING/VERIFYING may or may not have
  /// taken effect, so they become UNKNOWN_OUTCOME. Never auto-retried.
  private func reconcileLocked() {
    var stmt: OpaquePointer?
    var ids: [String] = []
    if sqlite3_prepare_v2(
      db, "SELECT action_id FROM actions WHERE state IN ('DISPATCHING','VERIFYING');",
      -1, &stmt, nil
    ) == SQLITE_OK {
      while sqlite3_step(stmt) == SQLITE_ROW {
        if let raw = sqlite3_column_text(stmt, 0) {
          ids.append(String(cString: raw))
        }
      }
    }
    sqlite3_finalize(stmt)
    for id in ids {
      _ = transitionLocked(actionId: id, to: .unknownOutcome)
      _ = appendAuditLocked(actionId: id, kind: "reconciling",
                            detail: "startup: dispatched outcome unknown")
    }
  }

  func propose(
    actionId: String, taskId: String, tier: Int, summary: String,
    origin: String, recipient: String, payloadHash: String
  ) -> Bool {
    guard openIfNeeded() else { return false }
    return queue.sync {
      var stmt: OpaquePointer?
      guard sqlite3_prepare_v2(db, """
        INSERT INTO actions(action_id,task_id,tier,state,summary,origin,recipient,
          payload_hash,confirmation,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,NULL,?,?);
        """, -1, &stmt, nil) == SQLITE_OK else { return false }
      defer { sqlite3_finalize(stmt) }
      let now = Date().timeIntervalSince1970
      bindText(stmt, 1, actionId)
      bindText(stmt, 2, taskId)
      sqlite3_bind_int(stmt, 3, Int32(tier))
      bindText(stmt, 4, AgentLedgerState.pendingApproval.rawValue)
      bindText(stmt, 5, summary)
      bindText(stmt, 6, origin)
      bindText(stmt, 7, recipient)
      bindText(stmt, 8, payloadHash)
      sqlite3_bind_double(stmt, 9, now)
      sqlite3_bind_double(stmt, 10, now)
      guard sqlite3_step(stmt) == SQLITE_DONE else { return false }
      return appendAuditLocked(actionId: actionId, kind: "proposed", detail: summary)
    }
  }

  func audit(actionId: String, kind: String, detail: String) -> Bool {
    guard openIfNeeded() else { return false }
    return queue.sync { appendAuditLocked(actionId: actionId, kind: kind, detail: detail) }
  }

  private func transitionLocked(
    actionId: String, to next: AgentLedgerState, confirmation: String? = nil
  ) -> Bool {
    guard let current = stateLocked(actionId: actionId),
          current.allowedNext.contains(next) else { return false }
    // One transaction: state change + timestamp commit together, or the
    // caller sees failure and must not proceed (write-ahead rule).
    guard exec("BEGIN IMMEDIATE;") else { return false }
    var stmt: OpaquePointer?
    var ok = false
    if sqlite3_prepare_v2(db, """
      UPDATE actions SET state=?, confirmation=COALESCE(?,confirmation), updated_at=?
      WHERE action_id=?;
      """, -1, &stmt, nil) == SQLITE_OK {
      bindText(stmt, 1, next.rawValue)
      if let confirmation = confirmation {
        bindText(stmt, 2, confirmation)
      } else {
        sqlite3_bind_null(stmt, 2)
      }
      sqlite3_bind_double(stmt, 3, Date().timeIntervalSince1970)
      bindText(stmt, 4, actionId)
      ok = sqlite3_step(stmt) == SQLITE_DONE
    }
    sqlite3_finalize(stmt)
    if ok && exec("COMMIT;") { return true }
    exec("ROLLBACK;")
    return false
  }

  func transition(actionId: String, to next: AgentLedgerState, confirmation: String? = nil) -> Bool {
    guard openIfNeeded() else { return false }
    return queue.sync { transitionLocked(actionId: actionId, to: next, confirmation: confirmation) }
  }

  /// Write-ahead dispatch gate: commits DISPATCHING before the caller may
  /// dispatch; false means the commit failed and dispatch is aborted.
  func beginDispatch(actionId: String) -> Bool {
    guard transition(actionId: actionId, to: .dispatching) else { return false }
    return audit(actionId: actionId, kind: "dispatched",
                 detail: "write-ahead commit before dispatch")
  }

  /// Resolve UNKNOWN_OUTCOME via read-only receipt check (machine) or a
  /// fresh owner decision (ownerAttested, duplicate warning required).
  func resolveUnknown(
    actionId: String, outcome: AgentLedgerState, confirmation: String,
    duplicateWarningShown: Bool
  ) -> Bool {
    if confirmation == "ownerAttested" && !duplicateWarningShown { return false }
    guard transition(actionId: actionId, to: outcome, confirmation: confirmation) else {
      return false
    }
    return audit(actionId: actionId, kind: "owner_resolved", detail: confirmation)
  }

  func state(actionId: String) -> String? {
    guard openIfNeeded() else { return nil }
    return queue.sync { stateLocked(actionId: actionId)?.rawValue }
  }

  /// Recovery card: summary + hash only, never the raw payload.
  /// Hash versioning: payload_hash stores the versioned hash verbatim
  /// ("sha256:<64 hex>" since V1.0.1, see AgentPolicyDescriptor.payloadHash).
  /// Rows written before V1.0.1 carry a bare 16-hex legacy hash; the card
  /// shows it as-is for history. No migration rewrites old rows — the raw
  /// payload was never stored, so they cannot be rehashed, and nothing
  /// compares a stored hash against a fresh one (approvals live in memory
  /// only), so a legacy hash can never authorise anything.
  func recoveryCard(actionId: String) -> [String: Any]? {
    guard openIfNeeded() else { return nil }
    return queue.sync {
      var stmt: OpaquePointer?
      guard sqlite3_prepare_v2(db, """
        SELECT summary,origin,recipient,payload_hash,state FROM actions WHERE action_id=?;
        """, -1, &stmt, nil) == SQLITE_OK else { return nil }
      defer { sqlite3_finalize(stmt) }
      bindText(stmt, 1, actionId)
      guard sqlite3_step(stmt) == SQLITE_ROW else { return nil }
      func col(_ i: Int32) -> String {
        sqlite3_column_text(stmt, i).map { String(cString: $0) } ?? ""
      }
      return [
        "summary": col(0), "origin": col(1), "recipient": col(2),
        "payloadHash": col(3), "state": col(4), "duplicateWarning": true,
      ]
    }
  }
}
