<h1 align="center">
  <img src="docs/logo.png" width="96" height="96" alt="">
  <br>
  Silo Franchises
</h1>

Find movie and TV franchises, match them to your libraries, and choose the artwork and order you want in [Silo](https://github.com/Silo-Server/silo-server). Silo Franchises is free and self-hosted.

[Quick start](#quick-start) · [Add a collection](#add-a-collection) · [Sort collections and titles](#sort-collections-and-titles) · [Bulk queue](#bulk-queue)

![Discover showing movie franchises in a poster grid with search and filters](docs/screenshots/discover.jpg)

*The screenshots use sample library data from the local preview. Available artwork and matches depend on your providers and Silo libraries.*

## Quick start

You need a running Silo server and Docker.

1. For Docker Compose, clone this repository and copy [.env.example](.env.example) to `.env` in the project directory. For Portainer, create a **Git repository** stack using [compose.yaml](compose.yaml).
2. Set the required variables below in `.env` or the Portainer stack settings.
3. If the external Docker network `proxy` doesn't exist, create it with `docker network create proxy`.
4. Run `docker compose up --build -d` or deploy the Portainer stack.
5. Open [Silo Franchises](http://127.0.0.1:8088) on the Docker host. Sign in with `APP_USER` (defaults to `admin`) and `APP_PASSWORD`. In **Settings**, choose the movie and TV libraries to use.

| Variable | Value |
| --- | --- |
| `SILO_URL` | Your Silo server address as seen from the container |
| `SILO_API_KEY` | A Silo key with catalog and collection access |
| `TMDB_READ_TOKEN` | Your TMDb API Read Access Token |
| `APP_PASSWORD` | A password of at least 16 characters for Silo Franchises |

Compose binds to `127.0.0.1:8088` by default. An HTTPS reverse proxy on the `proxy` network can forward to `silo-franchises:8080`. Keep the `poster-index` volume when upgrading to retain artwork indexes, settings, saved exclusions, franchise drafts and edit history.

![Settings with separate checkboxes for movie and TV libraries](docs/screenshots/library-settings.jpg)

## Add a collection

1. Open **Movies** or **TV shows** and choose **Discover**. Press `/` to search. For movies, search [TMDb](https://www.themoviedb.org/) collections or [TheTVDB](https://thetvdb.com/lists) official lists. TV shows use TheTVDB.
2. **Discover hides collections already in Silo by default.** To include them, open **Filters** and enable **Show collections already in Silo**. You can also choose English, Dutch or original titles, switch between grid and list views, or hide individual franchises from the three-dot menu.
3. Open a franchise, choose libraries and select **Preview library matches**. Resolve uncertain matches manually. Each library needs at least two distinct matched titles to receive the collection. Save a library preset to reuse your choices.
4. Choose a poster, review the details and select **Add to Silo**. For a TMDb movie collection, you can also turn on daily sync with TMDb.

**Artwork only** in Discover’s **Filters** hides collections without a poster preview on the current page. Your browser remembers the setting for Movies and TV shows. You still choose the final poster in the editor. Compare English-language posters from [ThePosterDB](https://theposterdb.com/) or enter a public HTTPS image URL. You can also browse movie backdrops from TMDb.

Use the **Page** dropdown above or below the results to jump between pages. When a source returns results one page at a time, the dropdown lists the pages you’ve visited and the next available page.

![Collection editor with details, library matches and poster choices](docs/screenshots/collection-editor.jpg)

For a hand-picked mix of movies and shows, open **Custom collection**. Select up to 200 titles from your libraries and optionally add a poster. Set `MDBLIST_API_KEY` to enable **Search MDBList** and match a public list to your libraries.

## Sort collections and titles

Open **My Collections** to change the order in Silo. The dropdown beside **Filters** only changes your view in this app.

| What you want to arrange | Which control to use |
| --- | --- |
| Collection cards within each group | **Sort collections A–Z**. Check one or more libraries for the current media type, or choose **Select all**. Apply once to see a result for each library. |
| Movies and shows inside collections | **Sort titles by release date**. Check the movie and TV libraries you want to include. Review the counts and choose **Apply oldest first**. |

To keep a collection in its current order, open **Choose collections to skip**, search by name, check the collection and select **Save selection**. The app remembers these exclusions across libraries for future release-date sorts. Saving the selection alone leaves the order unchanged.

**Shared collections have one title order in Silo.** If a collection appears in Movies and 4K Movies, sorting it through Movies also changes the order you see in 4K Movies. The app processes the collection once even if you select both libraries. Use **Shared only** in the skip list to find collections that also appear in libraries you left unchecked.

![My Collections with library choices and release-date sorting controls](docs/screenshots/my-collections.jpg)

## Maintain existing collections

**My Collections** shows artwork saved in Silo. Open a collection to edit its details. The current poster stays in place unless you choose a replacement. **Undo last edit** can restore recent metadata or artwork changes when available.

Use **Collection health** to find missing artwork and check linked manual collections for missing titles. To request those titles, enable Silo Requests and configure fulfillment in Silo. If your collection key lacks permission, set `SILO_REQUEST_API_KEY` to a profile-bound key with the `requests` scope. You can have the app add requested titles to manual collections when they reach a selected library.

## Bulk queue

Select franchises in **Discover** or queue edits from the collection editor. Open **Bulk queue**, choose Movies or TV, then use **Prepare selected** and **Preview changes**. Review the ready entries before applying them. The server saves franchise drafts so you can resume on another device. The separate custom collection queue stays in the browser where you created it.

![Bulk queue with library selection and preparation status for each franchise](docs/screenshots/bulk-preparation.jpg)

## License

The app is released under the [MIT License](LICENSE). Poster artwork and provider metadata are subject to the respective providers’ terms.
