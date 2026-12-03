package ai.openclaw.app.jarvis

import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

// 2026-11-29 (battery C6): when a backup run stops after failed uploads.
class PhotoBackupTest {
  @Test fun aRunStopsAtFiveFailuresInARowWhenTheDoorIsGone() =
    runBlocking {
      var asked = 0
      for (n in 1..4) assertNull(PhotoBackup.stopAfterFailures(n) { asked++; false })
      assertEquals(0, asked)
      assertEquals("door lost after 5 failures in a row", PhotoBackup.stopAfterFailures(5) { asked++; false })
      assertEquals(1, asked)
    }

  @Test fun aDoorThatStillAnswersMeansTheFilesFailedAndOnlyTwentyInARowStop() =
    runBlocking {
      var asked = 0
      for (n in 1..19) assertNull(PhotoBackup.stopAfterFailures(n) { asked++; true })
      assertEquals("one probe per streak", 1, asked)
      assertEquals("every upload failing", PhotoBackup.stopAfterFailures(20) { asked++; true })
    }
}
