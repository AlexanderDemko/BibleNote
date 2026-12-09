using System.Linq;
using BibleNote.Application.Controllers;
using BibleNote.Services.ModulesManager.Scheme.ZefaniaXml;
using FluentAssertions;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace BibleNote.Tests
{
    [TestClass]
    public class RichVerseTextTests
    {
        [TestMethod]
        public void Projects_semantic_styles_breaks_and_footnotes_without_adding_note_text_to_the_verse()
        {
            var verse = new VERS
            {
                Items = new object[]
                {
                    "Before ",
                    new STYLE
                    {
                        fs = TStyleFix.italic,
                        fsSpecified = true,
                        Items = new object[] { "italic" }
                    },
                    new BR { art = BreakType.xp },
                    new STYLE
                    {
                        id = "mybible-words-of-jesus",
                        Items = new object[] { " words" }
                    },
                    new NOTE
                    {
                        ex = "[a]",
                        Text = new[] { "Footnote body" }
                    }
                }
            };

            var result = VerseRichTextProjector.Project(verse);

            result.Text.Should().Be("Before italic words");
            result.Decorations.Select(item => item.Kind).Should().Equal("italic", "words-of-jesus");
            result.Decorations[0].StartOffset.Should().Be(7);
            result.Decorations[0].EndOffset.Should().Be(13);
            result.Breaks.Single().Kind.Should().Be("paragraph");
            result.Breaks.Single().Offset.Should().Be(13);
            result.Footnotes.Single().Marker.Should().Be("[a]");
            result.Footnotes.Single().Text.Should().Be("Footnote body");
            result.Text.Should().NotContain("Footnote body");
        }

        [TestMethod]
        public void Projects_wrapped_words_and_adjacent_mybible_anchors_without_number_text()
        {
            var result = VerseRichTextProjector.Project(new VERS { Items = new object[] {
                new GRAM { str = "0001 H0002 invalid", Items = new object[] { "Отец" } },
                " и ", new STYLE { fs = TStyleFix.italic, fsSpecified = true, Items = new object[] { "Бог," } },
                new GRAM { str = "2316" }, new GRAM { str = "G3588 G2316" }, " с нами."
            } }, 43);

            result.Text.Should().Be("Отец и Бог, с нами.");
            result.StrongNumbers.Should().HaveCount(2);
            result.StrongNumbers[0].Numbers.Should().Equal("G1", "H2");
            result.StrongNumbers[0].StartOffset.Should().Be(0);
            result.StrongNumbers[0].EndOffset.Should().Be(4);
            result.StrongNumbers[1].Numbers.Should().Equal("G2316", "G3588");
            result.Text.Substring(result.StrongNumbers[1].StartOffset,
                result.StrongNumbers[1].EndOffset - result.StrongNumbers[1].StartOffset).Should().Be("Бог");
            result.Decorations.Single().StartOffset.Should().Be(7);
        }

        [TestMethod]
        public void Strong_offsets_use_the_display_text_after_entity_decoding_and_part_markers()
        {
            var result = VerseRichTextProjector.Project(new VERS { Items = new object[] {
                "&amp; ", new GRAM { str = "H0430", Items = new object[] { "Б|ог" } },
                new NOTE { Text = new[] { "Сноска" } }
            } });
            result.Text.Should().Be("& Бог");
            result.StrongNumbers.Single().StartOffset.Should().Be(2);
            result.StrongNumbers.Single().EndOffset.Should().Be(5);
            result.StrongNumbers.Single().Numbers.Should().Equal("H430");
            result.Footnotes.Single().Offset.Should().Be(5);
        }

        [TestMethod]
        public void Unknown_testament_does_not_guess_a_bare_number_or_attach_an_orphan()
        {
            var result = VerseRichTextProjector.Project(new VERS { Items = new object[] {
                new GRAM { str = "G3588" }, "Слово", new GRAM { str = "3056" }
            } });
            result.Should().BeNull();
        }

        [DataTestMethod]
        [DataRow("G3056", true)]
        [DataRow("0430", true)]
        [DataRow("invalid", false)]
        public void Module_capability_detects_numbers_in_other_chapters_and_nested_styles(string number, bool expected)
        {
            var bible = new XMLBIBLE { BIBLEBOOK = new[] { new BIBLEBOOK { Items = new[] {
                new CHAPTER { Items = new object[] { new VERS { Items = new object[] { "Без разметки" } } } },
                new CHAPTER { Items = new object[] { new VERS { Items = new object[] {
                    new STYLE { Items = new object[] { new SUP { Items = new object[] {
                        new GRAM { str = number, Items = new object[] { "Слово" } }
                    } } } }
                } } } }
            } } } };
            bible.HasStrongNumbers.Should().Be(expected);
            new XMLBIBLE().HasStrongNumbers.Should().BeFalse();
        }
    }
}
