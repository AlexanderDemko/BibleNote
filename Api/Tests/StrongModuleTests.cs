using System.IO;
using System.Linq;
using BibleNote.Application.Controllers;
using FluentAssertions;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace BibleNote.Tests
{
    [TestClass]
    public class StrongModuleTests : TestsBase.TestsBase
    {
        [TestInitialize]
        public void Initialize()
        {
            base.Init();
            var directory = Path.Combine(TestDataDirectory, "Modules", "rst-strong");
            Directory.CreateDirectory(directory);
            foreach (var file in new[] { "manifest.xml", "bible.xml.gz" })
                File.Copy(ResolveApiFilePath("Modules", "rst-strong", file), Path.Combine(directory, file), true);
        }

        [TestMethod]
        public void Bundled_compressed_module_loads_with_valid_word_ranges_for_the_entire_bible()
        {
            var bible = ModulesManager.GetModuleBibleContent("rst-strong");
            var verses = 0;
            var words = 0;
            foreach (var book in bible.Books)
            foreach (var chapter in book.Chapters)
            foreach (var verse in chapter.Verses)
            {
                verses++;
                var projected = VerseRichTextProjector.Project(verse, book.Index);
                if (projected == null) continue;
                foreach (var word in projected.StrongNumbers)
                {
                    if (word.StartOffset < 0 || word.EndOffset <= word.StartOffset || word.EndOffset > projected.Text.Length
                        || string.IsNullOrWhiteSpace(projected.Text.Substring(word.StartOffset, word.EndOffset - word.StartOffset))
                        || word.Numbers.Any(number => !number.StartsWith(book.Index <= 39 ? "H" : "G")))
                        Assert.Fail($"Invalid Strong word at {book.Index} {chapter.Index}:{verse.Index}.");
                    words++;
                }
            }
            verses.Should().Be(31163);
            words.Should().BeGreaterThan(300000);
        }

        [TestMethod]
        public void Strong_verse_api_keeps_numbers_separate_and_philemon_coordinates_match_rst()
        {
            var controller = ActivatorUtilities.CreateInstance<VerseParsingController>(ServiceProvider);
            var john = controller.VerseText(new VerseTextRequest { Module = "rst-strong", BookIndex = 43, Chapter = 1, Verse = 1 }).Value;
            var verse = john.Verses.Single();
            john.HasStrongNumbers.Should().BeTrue();
            controller.VerseText(new VerseTextRequest { Module = "rst", BookIndex = 43, Chapter = 1 }).Value
                .HasStrongNumbers.Should().BeFalse();
            verse.Text.Should().Contain("Слово").And.NotContain("3056");
            verse.RichText.StrongNumbers.Should().Contain(item => item.Numbers.Contains("G3056")
                && verse.Text.Substring(item.StartOffset, item.EndOffset - item.StartOffset) == "Слово");
            var philemon = controller.VerseText(new VerseTextRequest { Module = "rst-strong", BookIndex = 57, Chapter = 1 }).Value;
            philemon.Verses.Single(item => item.Verse == 23).Text.Should().NotContain("Марк");
            philemon.Verses.Single(item => item.Verse == 24).Text.Should().StartWith("Марк");
            philemon.Verses.Single(item => item.Verse == 25).Text.Trim().Should().StartWith("Благодать");
        }
    }
}
