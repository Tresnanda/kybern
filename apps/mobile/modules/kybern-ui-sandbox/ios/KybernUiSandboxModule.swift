import ExpoModulesCore

/**
 * One thread for every realm: QuickJS is not thread-safe, and GCD's worker threads have 512 KB stacks, smaller than
 * a realm's capped JS stack plus native frames. Runs from different blocks queue on it in order.
 */
final class KuiWorker: Thread {
  private let condition = NSCondition()
  private var tasks: [() -> Void] = []
  private var stopped = false

  override init() {
    super.init()
    name = "kybern-ui-sandbox"
    stackSize = 8 << 20
    qualityOfService = .userInitiated
  }

  override func main() {
    while true {
      condition.lock()
      while tasks.isEmpty && !stopped {
        condition.wait()
      }
      if tasks.isEmpty {
        condition.unlock()
        return
      }
      let task = tasks.removeFirst()
      condition.unlock()
      autoreleasepool { task() }
    }
  }

  /** False once the worker has stopped. */
  @discardableResult
  func submit(_ task: @escaping () -> Void) -> Bool {
    condition.lock()
    defer { condition.unlock() }
    if stopped { return false }
    tasks.append(task)
    condition.signal()
    return true
  }

  /** Runs what is queued, then ends. */
  func finish() {
    condition.lock()
    stopped = true
    condition.signal()
    condition.unlock()
  }
}

/** Kybern UI block realms over the C core (`cpp/kui_sandbox.h`). Answers are `[status, text]`. */
public class KybernUiSandboxModule: Module {
  private let lock = NSLock()
  private var realms: [Int: OpaquePointer] = [:]
  /** Ids disposed before their realm was made: the realm is freed as soon as it exists. */
  private var disposedEarly = Set<Int>()
  private var thread: KuiWorker?

  private func worker() -> KuiWorker {
    lock.lock()
    defer { lock.unlock() }
    if let thread { return thread }
    let made = KuiWorker()
    made.start()
    thread = made
    return made
  }

  private func submit(_ promise: Promise, _ task: @escaping () -> Void) {
    if !worker().submit(task) {
      promise.resolve([4, "The block runtime has stopped."] as [Any])
    }
  }

  private static func evaluate(_ realm: OpaquePointer, _ code: String, _ budgetMs: Double) -> [Any] {
    var out: UnsafeMutablePointer<CChar>? = nil
    var outLength: Int = 0
    let status = code.utf8CString.withUnsafeBufferPointer { buffer in
      kui_realm_eval(realm, buffer.baseAddress, buffer.count - 1, budgetMs, &out, &outLength)
    }
    var text = ""
    if let out {
      text = String(decoding: UnsafeRawBufferPointer(start: out, count: outLength), as: UTF8.self)
    }
    kui_string_free(out)
    return [Int(status), text]
  }

  public func definition() -> ModuleDefinition {
    Name("KybernUiSandbox")

    Function("engine") { () -> String in
      String(cString: kui_engine())
    }

    AsyncFunction("create") { (id: Int, memoryBytes: Double, stackBytes: Double, setup: String, budgetMs: Double, promise: Promise) in
      self.submit(promise) {
        guard let realm = kui_realm_new(Int(memoryBytes), Int(stackBytes)) else {
          promise.resolve([4, "The block runtime did not start."] as [Any])
          return
        }
        self.lock.lock()
        let early = self.disposedEarly.remove(id) != nil
        if !early {
          if let old = self.realms[id] { kui_realm_free(old) }
          self.realms[id] = realm
        }
        self.lock.unlock()
        if early {
          kui_realm_free(realm)
          promise.resolve([4, "The realm was disposed."] as [Any])
          return
        }
        let result = KybernUiSandboxModule.evaluate(realm, setup, budgetMs)
        if (result[0] as? Int) != 0 {
          self.lock.lock()
          self.realms.removeValue(forKey: id)
          self.lock.unlock()
          kui_realm_free(realm)
        }
        promise.resolve(result)
      }
    }

    AsyncFunction("run") { (id: Int, code: String, budgetMs: Double, promise: Promise) in
      self.submit(promise) {
        self.lock.lock()
        let realm = self.realms[id]
        self.lock.unlock()
        guard let realm else {
          promise.resolve([4, "The realm is gone."] as [Any])
          return
        }
        promise.resolve(KybernUiSandboxModule.evaluate(realm, code, budgetMs))
      }
    }

    AsyncFunction("memory") { (id: Int, promise: Promise) in
      self.submit(promise) {
        self.lock.lock()
        let realm = self.realms[id]
        self.lock.unlock()
        let used = realm.map { Double(kui_realm_memory($0)) } ?? 0
        let peak = realm.map { Double(kui_realm_peak($0)) } ?? 0
        promise.resolve([used, peak] as [Any])
      }
    }

    Function("dispose") { (id: Int) in
      self.lock.lock()
      let realm = self.realms.removeValue(forKey: id)
      if realm == nil { self.disposedEarly.insert(id) }
      self.lock.unlock()
      guard let realm else { return }
      // Stop a run in progress now; free on the realm thread once it returns.
      kui_realm_cancel(realm)
      self.worker().submit { kui_realm_free(realm) }
    }

    OnDestroy {
      self.lock.lock()
      let held = Array(self.realms.values)
      self.realms.removeAll()
      self.disposedEarly.removeAll()
      let current = self.thread
      self.thread = nil
      self.lock.unlock()
      held.forEach { kui_realm_cancel($0) }
      current?.submit { held.forEach { kui_realm_free($0) } }
      current?.finish()
    }
  }
}
