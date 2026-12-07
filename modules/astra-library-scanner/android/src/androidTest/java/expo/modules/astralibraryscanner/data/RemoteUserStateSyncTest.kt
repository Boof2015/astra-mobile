package expo.modules.astralibraryscanner.data

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class RemoteUserStateSyncTest {
  @Test fun catalogRefreshPreservesUnavailableSnapshotsAcrossDatabaseReopen() = runBlocking {
    val context = ApplicationProvider.getApplicationContext<Context>()
    val repository = AstraLibraryRepository.get(context)
    suspend fun source(type: String): Long =
      (repository.createRemoteSource(type, "Refresh fixture", "https://fixture.invalid", "", true)
        .getValue("id") as Number).toLong()
    val jellyfin = source("jellyfin")
    val subsonic = source("subsonic")
    val localPlaylist = (repository.createPlaylist("Local mix", "normal", null).getValue("id") as Number).toLong()
    val jellyfinPath = "jellyfin://$jellyfin/track/saved"
    val savedPath = "subsonic://$subsonic/track/saved"
    val newPath = "subsonic://$subsonic/track/new"
    val mirror = mapOf("source_playlist_id" to "mix", "name" to "Server mix",
      "tracks" to listOf(mapOf("path" to savedPath, "title" to "Saved track")))

    suspend fun publish(type: String, sourceId: Long, paths: List<String>) {
      val sync = repository.beginRemoteSync(sourceId, type)
      repository.appendRemoteTracks(sync, paths.map { path ->
        mapOf("path" to path, "title" to path.substringAfterLast('/'), "source_track_id" to path.substringAfterLast('/'),
          "artist" to "Artist", "album" to "Album", "duration" to 60.0, "format" to "FLAC")
      })
      repository.commitRemoteSync(sync)
    }
    try {
      publish("jellyfin", jellyfin, listOf(jellyfinPath))
      publish("subsonic", subsonic, listOf(savedPath))
      repository.setFavorite(jellyfinPath, true)
      repository.replaceRemoteUserState(subsonic, "subsonic", listOf(savedPath), listOf(mirror))
      repository.addPlaylistEntries(localPlaylist, listOf(mapOf("trackPath" to savedPath)))
      val mirrorId = repository.userDb().userDao().getRemotePlaylists(subsonic).single().id
      val originalEntries = repository.userDb().userDao().getPlaylistTracks(mirrorId)

      repeat(2) {
        publish("jellyfin", jellyfin, listOf(jellyfinPath))
        publish("subsonic", subsonic, listOf(savedPath, newPath))
        // The starred read succeeded and the playlist detail failed.
        repository.replaceRemoteUserState(subsonic, "subsonic", listOf(newPath), null)
      }
      val catalog = Room.databaseBuilder(context, AstraCatalogDatabase::class.java, "astra-catalog.db").build()
      val user = Room.databaseBuilder(context, AstraUserDatabase::class.java, "astra-user.db").build()
      try {
        assertEquals("new", catalog.catalogDao().getActiveTrack(newPath)?.title)
        val dao = user.userDao()
        assertTrue(dao.isFavorite(jellyfinPath))
        assertTrue(dao.isFavorite(newPath))
        assertFalse(dao.isFavorite(savedPath))
        assertEquals(mirrorId, dao.getRemotePlaylists(subsonic).single().id)
        assertEquals(originalEntries, dao.getPlaylistTracks(mirrorId))
        assertEquals(listOf(savedPath), dao.getPlaylistTracks(localPlaylist).map { it.trackPath })
      } finally {
        user.close()
        catalog.close()
      }

      // Complete empty playlist and starred responses can clear their own imports independently.
      repository.replaceRemoteUserState(subsonic, "subsonic", null, emptyList())
      val dao = repository.userDb().userDao()
      assertTrue(dao.getRemotePlaylists(subsonic).isEmpty())
      assertTrue(dao.isFavorite(newPath))
      repository.replaceRemoteUserState(subsonic, "subsonic", emptyList(), null)
      assertFalse(dao.isFavorite(newPath))
      assertTrue(dao.isFavorite(jellyfinPath))
      assertEquals(listOf(savedPath), dao.getPlaylistTracks(localPlaylist).map { it.trackPath })

      repository.setFavorite(savedPath, true)
      publish("subsonic", subsonic, listOf(newPath))
      repository.replaceRemoteUserState(subsonic, "subsonic", emptyList(), null)
      assertTrue("Missing songs cannot report their server star", dao.isFavorite(savedPath))
      assertFalse(dao.isFavorite(newPath))
    } finally {
      repository.deletePlaylist(localPlaylist)
      repository.deleteRemoteSource(subsonic, purgeCatalog = true)
      repository.deleteRemoteSource(jellyfin, purgeCatalog = true)
    }
  }
}
