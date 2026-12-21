package expo.modules.kybernuisandbox

import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException

/** The C realm core (`cpp/kui_sandbox.c`) through JNI. */
internal object KuiNative {
  init {
    System.loadLibrary("kybern-ui-sandbox")
  }

  external fun nativeCreate(memory: Long, stack: Long): Long
  external fun nativeEval(ptr: Long, code: ByteArray, budgetMs: Double): ByteArray
  external fun nativeCancel(ptr: Long)
  external fun nativeMemory(ptr: Long): LongArray
  external fun nativeFree(ptr: Long)
  external fun nativeEngine(): String
}

/**
 * Kybern UI block realms. Every realm lives on one thread of its own: QuickJS is not thread-safe, the thread's stack
 * is large enough for the realm's capped JS stack plus native frames, and block code never runs on the JS or UI thread.
 * Runs from different blocks queue on it in order. Answers are `[status, text]` (see `cpp/kui_sandbox.h`).
 */
class KybernUiSandboxModule : Module() {
  private val lock = Any()
  private val realms = HashMap<Int, Long>()
  /** Ids disposed before their realm was made: the realm is freed as soon as it exists. */
  private val disposedEarly = HashSet<Int>()
  private var executor: ExecutorService? = null

  private fun worker(): ExecutorService = synchronized(lock) {
    executor ?: Executors.newSingleThreadExecutor { task ->
      Thread(null, task, "kybern-ui-sandbox", 8L * 1024 * 1024).apply { isDaemon = true }
    }.also { executor = it }
  }

  private fun submit(promise: Promise, task: () -> Unit) {
    try {
      worker().execute(task)
    } catch (_: RejectedExecutionException) {
      promise.resolve(listOf(4, "The block runtime has stopped."))
    }
  }

  private fun evaluate(ptr: Long, code: String, budgetMs: Double): List<Any> {
    val bytes = KuiNative.nativeEval(ptr, code.toByteArray(Charsets.UTF_8), budgetMs)
    if (bytes.isEmpty()) return listOf(3, "out of memory")
    return listOf(bytes[0].toInt(), String(bytes, 1, bytes.size - 1, Charsets.UTF_8))
  }

  override fun definition() = ModuleDefinition {
    Name("KybernUiSandbox")

    Function("engine") { KuiNative.nativeEngine() }

    AsyncFunction("create") { id: Int, memoryBytes: Double, stackBytes: Double, setup: String, budgetMs: Double, promise: Promise ->
      submit(promise) {
        val ptr = KuiNative.nativeCreate(memoryBytes.toLong(), stackBytes.toLong())
        if (ptr == 0L) {
          promise.resolve(listOf(4, "The block runtime did not start."))
          return@submit
        }
        val early = synchronized(lock) {
          if (disposedEarly.remove(id)) true else {
            realms[id]?.let { KuiNative.nativeFree(it) }
            realms[id] = ptr
            false
          }
        }
        if (early) {
          KuiNative.nativeFree(ptr)
          promise.resolve(listOf(4, "The realm was disposed."))
          return@submit
        }
        val result = evaluate(ptr, setup, budgetMs)
        if (result[0] != 0) {
          synchronized(lock) { realms.remove(id) }
          KuiNative.nativeFree(ptr)
        }
        promise.resolve(result)
      }
    }

    AsyncFunction("run") { id: Int, code: String, budgetMs: Double, promise: Promise ->
      submit(promise) {
        val ptr = synchronized(lock) { realms[id] }
        promise.resolve(if (ptr == null) listOf(4, "The realm is gone.") else evaluate(ptr, code, budgetMs))
      }
    }

    AsyncFunction("memory") { id: Int, promise: Promise ->
      submit(promise) {
        val ptr = synchronized(lock) { realms[id] }
        val values = if (ptr == null) longArrayOf(0, 0) else KuiNative.nativeMemory(ptr)
        promise.resolve(listOf(values[0].toDouble(), values[1].toDouble()))
      }
    }

    Function("dispose") { id: Int ->
      val ptr = synchronized(lock) {
        val held = realms.remove(id)
        if (held == null) disposedEarly.add(id)
        held
      }
      if (ptr != null) {
        // Stop a run in progress now; free on the realm thread once it returns.
        KuiNative.nativeCancel(ptr)
        try {
          worker().execute { KuiNative.nativeFree(ptr) }
        } catch (_: RejectedExecutionException) {
        }
      }
    }

    OnDestroy {
      val (held, pool) = synchronized(lock) {
        val all = realms.values.toList()
        realms.clear()
        disposedEarly.clear()
        val current = executor
        executor = null
        all to current
      }
      held.forEach { KuiNative.nativeCancel(it) }
      pool?.execute { held.forEach { KuiNative.nativeFree(it) } }
      pool?.shutdown()
    }
  }
}
