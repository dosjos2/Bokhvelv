using System.Text;
using System.Text.RegularExpressions;

namespace Bokhvelv;

public static class GenreNormalizer
{
    private static readonly Dictionary<string, string> Genres = CreateGenres();

    public static string Normalize(string? value)
    {
        var genres = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var entry in (value ?? "").Split(','))
        {
            var key = NormalizeKey(entry);
            if (Genres.TryGetValue(key, out var genre))
                genres.TryAdd(genre, genre);
        }
        return string.Join(", ", genres.Values);
    }

    private static Dictionary<string, string> CreateGenres()
    {
        var genres = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        Add("Action & Adventure", "action & adventure", "action and adventure", "action and adventure fiction");
        Add("Adventure", "adventure", "adventure stories");
        Add("Autobiography", "autobiography");
        Add("Biography", "biographies", "biography");
        Add("Biography & Autobiography", "biography & autobiography");
        Add("Children's Fiction", "children's fiction", "children's literature", "children's books/ages 9-12 fiction", "juvenile fiction");
        Add("Classic Literature", "classic literature", "literature - classics / criticism");
        Add("Comedy", "comedy");
        Add("Comic Fantasy", "comic fantasy");
        Add("Comics & Graphic Novels", "comics & graphic novels");
        Add("Coming of Age", "coming of age");
        Add("Crime Fiction", "crime fiction");
        Add("Dark Fantasy", "dark fantasy");
        Add("Dark Romance", "dark romance");
        Add("Mystery", "detective and mystery fiction", "detective and mystery stories", "mystery & detective", "mystery fiction", "mysteries & detective stories", "crime mysteries", "novela de misterio", "novela policíaca", "krim");
        Add("Domestic Fiction", "domestic fiction");
        Add("Drama", "drama");
        Add("Epic Fantasy", "epic");
        Add("Erotic Fiction", "erotic fiction");
        Add("Espionage", "espionage");
        Add("Fables", "fables");
        Add("Fantasy", "fantasy", "fantasy fiction", "american fantasy fiction", "english fantasy fiction", "polish fantasy fiction", "fantastique", "powieść fantastyczna polska");
        Add("Fiction", "fiction", "american fiction (fictional works by one author)", "british and irish fiction (fictional works by one author)", "fiction in spanish", "fiction: literature", "fictional works", "unabridged audio - fiction/general");
        Add("Ghost Stories", "ghost stories");
        Add("Gothic Horror", "gothic & horror", "gothic horror");
        Add("Historical Fiction", "historical", "holocaust literature");
        Add("Horror", "horror", "horror fiction", "horror tales", "american horror tales");
        Add("Humor", "humor", "humour", "humorous", "humorous stories", "american wit and humor", "black humor (literature)");
        Add("Literary Fiction", "literary fiction", "philosophical novels");
        Add("LGBTQ Fiction", "lgbtq novels");
        Add("LitRPG", "litrpg");
        Add("Memoir", "memoir");
        Add("Nonfiction", "nonfiction");
        Add("Paranormal Fiction", "paranormal", "paranormal fiction");
        Add("Poetry", "poetry", "poetry (poetic works by one author)");
        Add("Psychological Thriller", "psychological thriller");
        Add("Romance", "romance");
        Add("Satire", "parodies", "satire");
        Add("Science Fiction", "science fiction", "american science fiction", "english science fiction", "hard science-fiction");
        Add("Short Stories", "short stories", "austrian short stories", "christmas stories");
        Add("Supernatural Fiction", "supernatural", "occult & supernatural fiction");
        Add("Suspense", "suspense", "suspense & thriller");
        Add("Techno-Thriller", "techno-thriller");
        Add("Thriller", "thriller", "thrillers");
        Add("Travel", "travel");
        Add("True Crime", "true crime");
        Add("War Fiction", "war stories", "cuentos de guerra");
        Add("Western", "western");
        Add("Young Adult Fiction", "ya", "young adult fiction");

        return genres;

        void Add(string canonical, params string[] aliases)
        {
            foreach (var alias in aliases.Append(canonical))
                genres.TryAdd(NormalizeKey(alias), canonical);
        }
    }

    private static string NormalizeKey(string value) =>
        Regex.Replace(value.Normalize(NormalizationForm.FormKC).Trim().ToLowerInvariant(), @"\s+", " ");
}
