package expo.modules.astralibraryscanner.data

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class RemoteAvailabilityTest {
  @Test fun sharedAlbumAndSavedReferencesFollowSourceState() = runBlocking {
    val repo = AstraLibraryRepository.get(ApplicationProvider.getApplicationContext<Context>())
    val catalog = repo.catalogDb().catalogDao()
    val user = repo.userDb().userDao()
    suspend fun server(name: String) =
      (repo.createRemoteSource("jellyfin", name, "https://fixture.invalid", "", true)["id"] as Number).toLong()
    fun path(id: Long, song: String) = "jellyfin://$id/track/$song"
    suspend fun publish(id: Long, vararg songs: String) {
      val sync = repo.beginRemoteSync(id, "jellyfin")
      repo.appendRemoteTracks(sync, songs.map { song -> mapOf("path" to path(id, song), "source_track_id" to song,
        "title" to song, "artist" to "Stage 2b Artist", "album" to "Stage 2b Album", "format" to "FLAC") })
      repo.commitRemoteSync(sync)
    }
    val other = server("Other server")
    publish(other, "other")
    val otherPath = path(other, "other")
    val albumKey = catalog.getActiveTrack(otherPath)!!.albumIdentityKey
    suspend fun albumCount() = catalog.getAlbumSummary(catalog.getRevision(), albumKey)?.trackCount
    try {
      for (purge in listOf(false, true)) {
        val id = server("Test server")
        val original = user.getRemoteSource(id)!!
        val playlist = (repo.createPlaylist("Local mix", "normal", null)["id"] as Number).toLong()
        val saved = path(id, "saved")
        val missing = path(id, "missing")
        suspend fun savedRows() = (repo.getPlaylistEntries(playlist, 0, 10)["items"] as List<*>).map { it as Map<*, *> }
        try {
          publish(id, "saved", "missing")
          repo.addPlaylistEntries(playlist, listOf(saved, missing, otherPath).map { mapOf("trackPath" to it) })
          repo.setFavorite(missing, true)
          repo.recordTrackPlayed(saved)
          repo.replaceRemoteUserState(id, "jellyfin", null, listOf(mapOf("source_playlist_id" to "mirror", "name" to "Mirror")))
          assertEquals(3L, albumCount())
          publish(id, "saved")
          repo.setRemoteSourceStatus(id, "offline", "unreachable")
          assertEquals(2L, albumCount())
          assertEquals("source_offline", catalog.getActiveTrack(saved)?.availabilityReason)
          assertEquals("missing_upstream", savedRows()[1]["availability_reason"])
          assertEquals("missing", savedRows()[1]["fallback_title"])
          repo.setRemoteSourceStatus(id, "reachable", null)
          repo.setRemoteSourceStatus(id, "error", "Incomplete catalog")
          assertNull(catalog.getActiveTrack(saved)!!.availabilityReason)
          assertNull(catalog.getActiveTrack(missing))
          assertEquals("missing_upstream", savedRows()[1]["availability_reason"])
          repo.updateRemoteSource(id, mapOf("enabled" to false))
          assertEquals(1L, albumCount())
          assertTrue(user.getVisiblePlaylists().none { it.remoteSourceId == id })
          assertEquals("source_disabled", savedRows().first()["availability_reason"])
          repo.updateRemoteSource(id, mapOf("enabled" to true))
          assertEquals(2L, albumCount())
          assertEquals(1, user.getVisiblePlaylists().count { it.remoteSourceId == id })
          assertEquals("missing_upstream", savedRows()[1]["availability_reason"])
          publish(id, "saved", "missing")
          assertEquals(3L, albumCount())
          publish(id, "saved")
          assertEquals(2L, repo.countRemoteSourceTracks(id))
          repo.deleteRemoteSource(id, purge)
          assertEquals(1L, albumCount())
          assertNull(repo.getRemoteSource(id))
          assertTrue(user.getRemotePlaylists(id).isEmpty())
          assertEquals(!purge, user.isFavorite(missing))
          assertEquals(!purge, user.getPlaybackHistory(saved) != null)
          val history = (repo.getRecentTimelinePage(null, 50)["items"] as List<*>).map { it as Map<*, *> }
          val play = history.firstOrNull { it["path"] == saved }
          if (purge) assertNull(play) else {
            assertEquals("source_removed", play?.get("availability_reason"))
            assertEquals("saved", play?.get("title"))
            assertNull(play?.get("track"))
          }
          val rows = savedRows()
          assertEquals(if (purge) listOf(otherPath) else listOf(saved, missing, otherPath), rows.map { it["track_path"] })
          assertEquals(rows.lastIndex, rows.last()["position"])
          if (purge) assertTrue(catalog.getRetainedTracks(listOf(saved, missing)).isEmpty())
          else assertTrue(rows.take(2).all { it["track"] == null && it["availability_reason"] == "source_removed" })
        } finally {
          repo.deletePlaylist(playlist)
          // Restore the fixture connection so its deliberately retained rows can be cleaned up.
          user.putRemoteSource(original)
          repo.deleteRemoteSource(id, true)
        }
      }
    } finally {
      repo.deleteRemoteSource(other, true)
    }
  }
}
